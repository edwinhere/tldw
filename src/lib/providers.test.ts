import { describe, expect, it } from 'vitest';
import { createAiService } from './providers';

describe('provider request configuration', () => {
  it('disables DeepSeek thinking so reasoning cannot exhaust maxTokens', async () => {
    let requestBody: Record<string, unknown> | undefined;
    const fetchMock: typeof fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'cmpl-test',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'hello' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const service = createAiService(
      {
        provider: 'deepseek',
        model: 'deepseek-flash',
        apiKeys: { deepseek: 'test-key' },
      },
      fetchMock,
    );
    const response = await service.chat(
      {
        chatPrompt: [{ role: 'user', content: 'hi' }],
        modelConfig: { maxTokens: 100 },
      },
      { stream: false },
    );
    expect(requestBody).toBeDefined();
    expect(requestBody?.thinking).toEqual({ type: 'disabled' });
    expect(requestBody?.reasoning_effort).toBeUndefined();
    expect(JSON.stringify(response)).toContain('hello');
  });
});
