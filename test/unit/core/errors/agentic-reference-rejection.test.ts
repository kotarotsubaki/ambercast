import { expect, it } from 'vitest';
import {
  AgenticReferenceInvalidError,
  AgenticReferenceRejection,
} from '#core/errors/agentic-reference-rejection.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { AmbercastError } from '#core/errors/types.js';

it('carries a correctable reference rejection outside the public error contract', () => {
  const rejection = new AgenticReferenceRejection('ambercast_perform', 'url-unreplaced', ['action', 'url']);

  expect(rejection).toBeInstanceOf(Error);
  expect(rejection.name).toBe('AgenticReferenceRejection');
  expect(rejection).not.toBeInstanceOf(AmbercastError);
  expect(rejection).toMatchObject({
    tool: 'ambercast_perform',
    reason: 'url-unreplaced',
    path: ['action', 'url'],
  });
});

it('keeps submitted text out of the internal rejection message', () => {
  const rejection = new AgenticReferenceRejection('ambercast_perform', 'url-unreplaced', ['action', 'url']);
  expect(rejection.message).not.toContain('/docs/{{privateName}}');
});

it.each([
  ['ambercast_perform', ['action', 'url']],
  ['ambercast_perform', ['action', 'value']],
  ['ambercast_evaluate_assert', ['check', 'text']],
  ['ambercast_evaluate_assert', ['check', 'pattern']],
] as const)('classifies the final %s rejection at %j', (tool, path) => {
  const error = new AgenticReferenceInvalidError(tool, path);
  const details = { issues: [{ code: 'schema-mismatch', path }] };

  expect(error).toBeInstanceOf(AiResponseInvalidError);
  expect(error).toMatchObject({ tool, path, kind: 'ai-response-invalid', exitCode: 3 });
  expect(error.message).toBe(`The ${tool} input contains an invalid run reference.`);
  expect(error.details).toStrictEqual(details);
  expect(JSON.parse(JSON.stringify(error.details))).toStrictEqual(details);
});
