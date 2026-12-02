/** The account gate on subscriptions (accounts spec §4.2). The schema has none yet, so one is made here. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { createYoga } from 'graphql-yoga';
import { accountGate } from './account-gate.js';
import type { GraphQLContext } from './builder.js';

/** Sends `subscription { signIn }`; `started` says whether its source ran. */
async function subscribe(user: GraphQLContext['user'], accept: string): Promise<{ started: boolean; status: number; text: string }> {
  let started = false;
  const source = async function* () {
    started = true;
    yield { signIn: 'private' };
  };
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({ name: 'Query', fields: { ok: { type: GraphQLString } } }),
    subscription: new GraphQLObjectType({ name: 'Subscription', fields: { signIn: { type: GraphQLString, subscribe: source } } }),
  });
  const yoga = createYoga({ schema, logging: false, plugins: [accountGate], context: { identity: { uid: 'zz-a', authTime: 1 }, user } });
  const response = await yoga.fetch('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept },
    body: JSON.stringify({ query: 'subscription { signIn }' }),
  });
  return { status: response.status, text: await response.text(), started };
}

test('with no account, a subscription never starts, even one named signIn', async () => {
  for (const accept of ['text/event-stream', 'application/json']) {
    const { started, text } = await subscribe(null, accept);
    assert.equal(started, false, accept);
    assert.ok(text.includes('ACCOUNT_REQUIRED'), text);
  }
  assert.equal((await subscribe(null, 'application/json')).status, 403);
});

test('with an account, a subscription runs', async () => {
  const { started, text } = await subscribe({ id: 'zz-a', isOperator: false }, 'text/event-stream');
  assert.equal(started, true);
  assert.ok(text.includes('private'), text);
});
