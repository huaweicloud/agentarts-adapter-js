import { existsSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { assert, dist, readJson, run, workspace } from './npm-release.mjs'

/**
 * Pack each plugins/<directory> DSH bundle as an npm tarball that the Plugin
 * Manager can install directly. Run `pnpm build` first so every dist/ and lib/
 * artifact in the tarballs is current.
 *
 * The private @agentarts/harness-dsh-shared workspace package is copied into
 * every consumer bundle and its import specifiers are rewritten, so an
 * installed tarball never needs a workspace checkout to resolve it.
 */

const pluginsDirectory = join(workspace, 'plugins')
const sharedDirectory = join(workspace, 'shared')
const outputDirectory = join(dist, 'plugins')
const sharedName = '@agentarts/harness-dsh-shared'
const sharedVendorDirectory = join('vendor', 'harness-dsh-shared')

rmSync(outputDirectory, { recursive: true, force: true })
mkdirSync(outputDirectory, { recursive: true })

const candidates = readdirSync(pluginsDirectory, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .flatMap(name => {
        const directory = join(pluginsDirectory, name)
        const manifestPath = join(directory, 'package.json')
        if (!existsSync(manifestPath)) {
            console.log(`skip ${name}: no package.json`)
            return []
        }
        const manifest = readJson(manifestPath)
        if (!manifest.dsh?.bundle?.patch) {
            console.log(`skip ${name}: no dsh.bundle.patch`)
            return []
        }
        return [{ name, directory, manifest }]
    })

function walkFiles(directory, visit) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) walkFiles(path, visit)
        else visit(path)
    }
}

function referencesShared(manifest) {
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
        .some(section => manifest[section]?.[sharedName] !== undefined)
}

function inlineShared(stagingDirectory, manifest) {
    const vendorDirectory = join(stagingDirectory, sharedVendorDirectory)
    mkdirSync(join(vendorDirectory, 'dist'), { recursive: true })
    for (const file of ['package.json', 'tool-storage.mjs', 'tool-storage.d.ts']) {
        cpSync(join(sharedDirectory, file), join(vendorDirectory, file))
    }
    for (const file of readdirSync(join(sharedDirectory, 'dist'), { withFileTypes: true })) {
        if (!file.isFile() || !/\.(?:js|d\.ts)$/.test(file.name)) continue
        cpSync(join(sharedDirectory, 'dist', file.name), join(vendorDirectory, 'dist', file.name))
    }

    const runtimeMain = join(vendorDirectory, 'dist', 'index.js')
    const runtimeStorage = join(vendorDirectory, 'tool-storage.mjs')
    walkFiles(stagingDirectory, file => {
        if (file === join(vendorDirectory, 'package.json')) return
        if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) return
        let text = readFileSync(file, 'utf8')
        const original = text
        const rewrite = (specifier, target) => {
            let path = relative(dirname(file), target).split(sep).join('/')
            if (!path.startsWith('.')) path = `./${path}`
            for (const quote of ['\'', '"']) {
                text = text.split(`${quote}${specifier}${quote}`).join(`${quote}${path}${quote}`)
            }
        }
        rewrite(`${sharedName}/tool-storage`, runtimeStorage)
        rewrite(sharedName, runtimeMain)
        if (text !== original) writeFileSync(file, text)
    })

    assert.ok(Array.isArray(manifest.files), `${manifest.name}: package.json needs a files list`)
    if (!manifest.files.includes('vendor')) manifest.files.push('vendor')
}

function removeWorkspaceDependencies(manifest, pluginName) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const dependencies = manifest[section]
        if (!dependencies) continue
        for (const [name, version] of Object.entries(dependencies)) {
            if (typeof version !== 'string' || !version.startsWith('workspace:')) continue
            // A consuming package's devDependencies are not installed, so dropping
            // an unresolved workspace entry there is safe. Runtime entries must
            // have been handled above.
            if (name === sharedName || section === 'devDependencies') {
                delete dependencies[name]
                continue
            }
            throw new Error(`${pluginName}: unresolved workspace ${section}.${name}: ${version}`)
        }
        if (section !== 'devDependencies' && Object.keys(dependencies).length === 0) delete manifest[section]
    }
}

function entryPath(manifest) {
    const rootExport = manifest.exports?.['.']
    if (typeof rootExport === 'string') return rootExport
    if (rootExport && typeof rootExport === 'object') {
        return rootExport.default ?? rootExport.import ?? rootExport.types ?? manifest.main
    }
    return manifest.main
}

function normalize(path) {
    return path.replace(/^\.\//, '').split(sep).join('/')
}

const results = []
for (const { name, directory, manifest } of candidates) {
    const stagingDirectory = mkdtempSync(join(tmpdir(), `dsh-plugin-${name}-`))
    try {
        cpSync(directory, stagingDirectory, {
            recursive: true,
            filter: source => basename(source) !== 'node_modules' && basename(source) !== '.git',
        })

        const packagedManifest = structuredClone(manifest)
        const inlinedShared = referencesShared(packagedManifest)
        if (inlinedShared) inlineShared(stagingDirectory, packagedManifest)
        removeWorkspaceDependencies(packagedManifest, name)
        writeFileSync(join(stagingDirectory, 'package.json'), `${JSON.stringify(packagedManifest, null, 2)}\n`)

        const stdout = run('npm', [
            'pack', '--json', '--ignore-scripts', '--pack-destination', outputDirectory,
        ], { cwd: stagingDirectory, capture: true })
        const [pack] = JSON.parse(stdout)
        const files = new Set(pack.files.map(file => normalize(file.path)))
        const required = [manifest.dsh.bundle.patch, entryPath(manifest)]
        if (!required[1]) throw new Error(`${name}: package has no entry point`)
        for (const path of required) assert.ok(files.has(normalize(path)), `${name}: ${pack.filename} lacks ${path}`)

        for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
            for (const [dependency, version] of Object.entries(packagedManifest[section] ?? {})) {
                assert.ok(!String(version).startsWith('workspace:'),
                    `${name}: ${section}.${dependency} still uses ${version}`)
            }
        }

        results.push({
            name,
            version: manifest.version,
            file: pack.filename,
            size: pack.size,
            entryCount: pack.entryCount,
            inlinedShared,
        })
        console.log(`packed ${pack.filename} (${pack.entryCount} files, ${pack.size} bytes)${inlinedShared ? ' [inlined shared]' : ''}`)
    } finally {
        rmSync(stagingDirectory, { recursive: true, force: true })
    }
}

console.log(`\n${results.length} DSH plugin tarballs in ${outputDirectory}`)
