/** Refuses everything except signIn to a caller with no account (ADR-0040 item 6; accounts spec §4.2). */
import { GraphQLError, Kind, type DocumentNode } from 'graphql';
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

/** Yoga plugin, run before every operation. Default-deny: a new operation is refused unless it is signIn. */
export const accountGate: Plugin<GraphQLContext> = {
  onExecute({ args, setResultAndStopExecution }) {
    const { user } = args.contextValue as GraphQLContext;
    if (user || isSignInOnly(args.document)) return;
    setResultAndStopExecution({ errors: [accountRequired()] });
  },
};
