/** Platform GraphQL contract checks that need no database (planning spec ff-platform-integration-spec §6.1,
 * §6.6): every operator document validates against the schema, and the nullability the contract relies on
 * holds (null = not sent / unavailable; non-null otherwise). */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { GraphQLObjectType, parse, validate } from 'graphql';
import { schema } from '../../../graphql/schema.js';

const operatorDirectory = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..', 'persisted', 'operator');

/** The printed type of one field. */
function fieldType(typeName: string, fieldName: string): string {
  const type = schema.getType(typeName);
  assert.ok(type instanceof GraphQLObjectType, `${typeName} is an object type`);
  const field = type.getFields()[fieldName];
  assert.ok(field, `${typeName}.${fieldName} exists`);
  return String(field.type);
}

test('every operator document validates against the schema', () => {
  for (const file of readdirSync(operatorDirectory)) {
    const errors = validate(schema, parse(readFileSync(join(operatorDirectory, file), 'utf8')));
    assert.deepEqual(errors.map((error) => error.message), [], file);
  }
});

test('contract nullability: values not sent are nullable; identities and lists are not', () => {
  assert.equal(fieldType('ScoringRule', 'points'), 'Float', 'a key sent without a value');
  assert.equal(fieldType('ScoringRule', 'statKey'), 'String!');
  assert.equal(fieldType('LeagueSettings', 'scoring'), '[ScoringRule!]!');
  assert.equal(fieldType('LeagueSettings', 'taxi'), 'TaxiRules!');
  assert.equal(fieldType('LeagueRostersResult', 'collection'), 'RosterCollection', 'null when data is null');
  assert.equal(fieldType('LeagueRostersResult', 'data'), '[FantasyTeam!]');
  assert.equal(fieldType('MatchupSlot', 'sourcePoints'), 'Float', 'not posted is null, never 0');
  assert.equal(fieldType('Query', 'fantasyLeague'), 'FantasyLeague', 'null when absent or not reachable');
  assert.equal(fieldType('Query', 'fantasyLeagues'), 'FantasyLeaguesResult!');
  assert.equal(fieldType('Mutation', 'connectSleeper'), 'PlatformConnection!');
  assert.equal(fieldType('Mutation', 'refreshFantasyLeague'), 'FantasyLeague!');
  assert.equal(fieldType('ResourceFreshness', 'state'), 'FreshnessState!');
});
