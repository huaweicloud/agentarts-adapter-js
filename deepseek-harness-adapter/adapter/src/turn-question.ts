import { ProtocolHttpError } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedQuestion, ManagedQuestionAnswer, RuntimeEvent, TurnHandle } from '@agentarts/harness-dsh-runtime'

const APPROVAL = 'permission_interrupt'
type QuestionSource = 'permission_interrupt' | 'confirm_interrupt' | 'ask_user_interrupt'
export interface PendingQuestion {
    resumeId: string
    source: QuestionSource
    questions: ManagedQuestion[]
    answering?: boolean
    answer(answers: ManagedQuestionAnswer[], signal: AbortSignal): boolean | Promise<boolean>
}

export function turnQuestion(turn: TurnHandle,
    event: Extract<RuntimeEvent, { type: 'permission_request' | 'managed_question' }>): PendingQuestion | undefined {
    if (event.type === 'managed_question') return {
        resumeId: event.id, source: event.source, questions: event.questions,
        answer: (answers, signal) => turn.answerQuestion?.(event.id, answers, signal) ?? false,
    }
    const options = new Map<string, string>()
    for (const option of event.options) {
        const choice = option as { optionId?: string; kind?: string }
        if (choice.optionId && choice.kind === 'allow_once') options.set('Allow once', choice.optionId)
        if (choice.optionId && choice.kind === 'reject_once') options.set('Reject', choice.optionId)
    }
    if (!options.size) return
    return {
        resumeId: event.requestId,
        source: APPROVAL,
        questions: [{ question: 'Allow this tool to execute?', options: [...options.keys()].map(label => ({ label })) }],
        answer: answers => turn.answerPermission(event.requestId,
            options.get(answers[0]?.selected_options[0]) ?? null),
    }
}

export function validateAnswers(pending: PendingQuestion, answers: ManagedQuestionAnswer[]) {
    if (answers.length !== pending.questions.length || answers.some((answer, index) => {
        const question = pending.questions[index]
        const selected = answer.selected_options
        return selected.some(label => !question.options?.some(option => option.label === label)) ||
            (!question.multi_select && selected.length > 1) ||
            (pending.source === APPROVAL ? selected.length !== 1 || Boolean(answer.custom_input)
                : !selected.length && !answer.custom_input?.trim())
    })) throw new ProtocolHttpError(400, 'INVALID_ANSWER', 'Answer each question with valid choices or text')
}
