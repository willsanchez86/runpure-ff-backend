/** Refuses everything except signIn to a caller with no account (ADR-0040 item 6; accounts spec §4.2). */
import { GraphQLError, Kind, type DocumentNode, type ExecutionResult } from 'graphql';
import type { Plugin } from 'graphql-yoga';
import type { GraphQLContext } from './builder.js';

/** The refusal: HTTP 403 with the code the frontend reads. */
export function accountRequired(): GraphQLError {
  return new GraphQLError('This sign-in has no account yet.', {
    extensions: { code: 'ACCOUNT_REQUIRED', http: { status: 403 } },
  });
}

/** True only for one mutation whose single top-level selection is the field signIn. */
export function isSignInOnly(document: DocumentNode): boolean {
  const [operation, ...others] = document.definitions;
  if (others.length > 0 || operation?.kind !== Kind.OPERATION_DEFINITION || operation.operation !== 'mutation') return false;
  const [selection, ...rest] = operation.selectionSet.selections;
  return rest.length === 0 && selection?.kind === Kind.FIELD && selection.name.value === 'signIn';
}

/** What the gate needs from Yoga's execute and subscribe hooks. */
interface OperationHook {
  args: { contextValue?: unknown; document: DocumentNode };
  setResultAndStopExecution: (result: ExecutionResult) => void;
}

/** Stops the operation unless the caller has an account or it is signIn. */
function requireAccount({ args, setResultAndStopExecution }: OperationHook): void {
  const { user } = args.contextValue as GraphQLContext;
  if (user || isSignInOnly(args.document)) return;
  setResultAndStopExecution({ errors: [accountRequired()] });
}

/** Yoga plugin, run before every operation. Default-deny: a new operation is refused unless it is signIn. */
export const accountGate: Plugin<GraphQLContext> = {
  onExecute: requireAccount,
  // the schema has no subscriptions today; one added later is refused too
  onSubscribe: requireAccount,
};
