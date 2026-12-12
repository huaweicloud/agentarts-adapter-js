import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { messageId, textFits } from './shared/message-parts.mjs';

export function btwCommand(memory) {
  return {
    name: 'agentarts-btw',
    inject: ['commands', 'llm', 'sessions'],
    apply(ctx) {
      ctx.effect(() => ctx.commands.register({
        name: 'btw',
        description: 'Ask a side question and save the exchange in an AgentArts message branch.',
        input: { hint: 'Question' },
        recordInput: false,
        async handler({ agent, commandId, rawInput, signal }) {
          const question = rawInput.trim();
          if (!question || !textFits(question)) return { kind: 'error', text: 'Enter a valid text question for /btw.' };
          const selection = agent.model.current();
          if (!selection) return { kind: 'error', text: 'Select a model before using /btw.' };

          const { session } = agent;
          // The command registry appends command/run immediately before calling this handler.
          const root = session.snapshotEvents().at(-2);
          const transcript = session.deriveMessages()
            .filter(({ role }) => role === 'user' || role === 'assistant')
            .map(({ role, content }) => ({ role, text: content.filter(block => block.type === 'text')
              .map(block => block.text).join('\n') }))
            .filter(({ text }) => text);
          const assembler = new BlockAssembler();
          let finished = false;
          for await (const chunk of ctx.llm.stream({
            ...selection,
            system: 'Answer the side question using the supplied conversation as context.',
            messages: [createUserMessage({ source: { kind: 'user' }, content: [
              { type: 'text', text: JSON.stringify({ conversation: transcript, question }) },
            ] })],
            signal,
          })) {
            assembler.push(chunk);
            if (chunk.type === 'finish') finished = chunk.reason.kind === 'stop';
          }
          signal.throwIfAborted();
          const answer = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n');
          if (!finished || !answer.trim() || !textFits(answer)) {
            return { kind: 'error', text: 'The side question did not receive a complete text answer.' };
          }

          await ctx.sessions.flush(session);
          signal.throwIfAborted();
          const name = `btw-${commandId}`;
          const branch = root ? { name, root_message_id: messageId(root.seq) } : { name };
          await memory.appendMessages(session.id, {
            branch,
            prev_seq: root ? root.seq + 1 : 0,
            idempotency_key: name,
            messages: [
              { role: 'user', parts: [{ type: 'text', text: question }], skip_extract: true },
              { role: 'assistant', parts: [{ type: 'text', text: answer }], skip_extract: true },
            ],
          });
          return { kind: 'success', text: answer };
        },
      }));
    },
  };
}
