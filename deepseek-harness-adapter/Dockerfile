# AgentArts × DeepSeek Harness Adapter
FROM docker.m.daocloud.io/library/node:24-slim

ARG DSH_VERSION=0.2.2-rc.3

ENV DOCKER_CONTAINER=true \
    HUAWEICLOUD_SDK_REGION=cn-southwest-2 \
    PORT=8080 \
    AGENTARTS_BIND_IP=0.0.0.0 \
    DSH_HOME=/opt/dsh-home \
    AGENTRUN_DIR=/home/agentarts \
    DSH_AGENT_CWD=/home/agentarts/work \
    npm_config_registry=https://registry.npmmirror.com

# node:24-slim 自带 UID/GID 1000 的 node 用户，直接复用，不要再 groupadd/useradd 1000

# DSH CLI（linux/arm64，npm 安装）+ pnpm（profile 依赖安装需要）
RUN npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" pnpm@12.21.0

WORKDIR /app

# 先拷贝依赖清单，在镜像内原生安装生产依赖（Linux 符号链接）。
# 不要拷 Windows pnpm 的 node_modules：junction/符号链接无法在镜像里可靠还原。
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY shared/package.json shared/
COPY runtime/package.json runtime/
COPY adapter/package.json adapter/
COPY plugins/dsh-agentarts-memory/package.json plugins/dsh-agentarts-memory/
COPY plugins/dsh-skill-obs/package.json plugins/dsh-skill-obs/
COPY plugins/dsh-agentarts-tool-policy/package.json plugins/dsh-agentarts-tool-policy/
COPY plugins/dsh-agentarts-assistant-stream/package.json plugins/dsh-agentarts-assistant-stream/
COPY plugins/dsh-agentarts-task-optimizer/package.json plugins/dsh-agentarts-task-optimizer/
COPY plugins/dsh-agentarts-session-checkpoint-policy/package.json plugins/dsh-agentarts-session-checkpoint-policy/
COPY plugins/dsh-agentarts-session-persistence-jsonl/package.json plugins/dsh-agentarts-session-persistence-jsonl/
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# 再拷源码与构建产物（dist 已在宿机构建；node_modules 已被 .dockerignore 排除）
COPY . .

RUN mkdir -p /opt/dsh-home /home/agentarts/skills /home/agentarts/sessions /home/agentarts/work && \
    chown -R node:node /opt/dsh-home /home/agentarts /app && \
    chmod -R a+rX /app

# 构建期预装 acp profile 依赖（记忆/OBS 插件 vendor + esdk-obs-nodejs 等）。
# 启动时指纹一致会跳过重装，只按真实 agent_metadata 重新渲染 patch。
# 此步以 root 执行，产物必须 chown 给 node，否则运行时覆盖文件报 EACCES。
RUN DSH_HOME=/opt/dsh-home node --input-type=module -e \
    "import {loadAdapterConfig} from './adapter/dist/config.js'; \
     import {materializeProfile} from './adapter/dist/patch.js'; \
     materializeProfile(loadAdapterConfig());" && \
    chown -R node:node /opt/dsh-home

EXPOSE 8080

USER node

CMD ["node", "scripts/container-start.mjs"]
