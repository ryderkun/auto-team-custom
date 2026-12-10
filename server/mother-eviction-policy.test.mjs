import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateOriginalMotherEviction,
  isOwnerRoleValue,
  normalizeTeamFlag,
  originalMotherIdentity,
} from './mother-eviction-policy.mjs';

test('normalizeTeamFlag and isOwnerRoleValue normalize expected inputs', () => {
  assert.equal(normalizeTeamFlag(undefined), false);
  assert.equal(normalizeTeamFlag(true), true);
  assert.equal(normalizeTeamFlag('true'), true);
  assert.equal(normalizeTeamFlag('off', true), false);
  assert.equal(isOwnerRoleValue('account-owner'), true);
  assert.equal(isOwnerRoleValue('owner'), true);
  assert.equal(isOwnerRoleValue('account_owner'), true);
  assert.equal(isOwnerRoleValue('standard-user'), false);
});

test('evaluateOriginalMotherEviction requires full seats, all joined children promoted to owner, and all holding valid Team JSON', () => {
  const mother = {
    id: 'm1',
    email: 'mother@example.com',
    chatgptUserId: 'u-mother',
    autoEvictOriginalMother: true,
  };
  const children = [
    { id: 'c1', email: 'c1@example.com', hasJson: true, exp: 1000 },
    { id: 'c2', email: 'c2@example.com', hasJson: true, exp: 2000 },
  ];
  const fullSeats = { entitled: 3, inUse: 3, held: 0, reserved: 0, remaining: 0 };

  // 1. Not full -> blocked
  const notFull = evaluateOriginalMotherEviction({
    mother,
    members: [
      { id: 'u-mother', email: 'mother@example.com', role: 'account-owner' },
      { id: 'u-c1', email: 'c1@example.com', role: 'account-owner' },
    ],
    children,
    seatAvailability: { entitled: 3, inUse: 2, held: 0, reserved: 0, remaining: 1 },
    hasValidTeamJson: (c) => c.hasJson,
  });
  assert.equal(notFull.eligible, false);
  assert.equal(notFull.code, 'seats_not_full');

  // 2. Full, but one child still standard-user -> blocked
  const notAllOwners = evaluateOriginalMotherEviction({
    mother,
    members: [
      { id: 'u-mother', email: 'mother@example.com', role: 'account-owner' },
      { id: 'u-c1', email: 'c1@example.com', role: 'account-owner' },
      { id: 'u-c2', email: 'c2@example.com', role: 'standard-user' },
    ],
    children,
    seatAvailability: fullSeats,
    hasValidTeamJson: (c) => c.hasJson,
  });
  assert.equal(notAllOwners.eligible, false);
  assert.equal(notAllOwners.code, 'children_not_all_owners');
  assert.deepEqual(notAllOwners.missingOwnerEmails, ['c2@example.com']);

  // 3. Full & all owners, but one child missing Team JSON -> blocked
  const missingJson = evaluateOriginalMotherEviction({
    mother,
    members: [
      { id: 'u-mother', email: 'mother@example.com', role: 'account-owner' },
      { id: 'u-c1', email: 'c1@example.com', role: 'account-owner' },
      { id: 'u-c2', email: 'c2@example.com', role: 'account-owner' },
    ],
    children: [
      { id: 'c1', email: 'c1@example.com', hasJson: true, exp: 1000 },
      { id: 'c2', email: 'c2@example.com', hasJson: false, exp: 0 },
    ],
    seatAvailability: fullSeats,
    hasValidTeamJson: (c) => c.hasJson,
  });
  assert.equal(missingJson.eligible, false);
  assert.equal(missingJson.code, 'children_missing_team_json');
  assert.deepEqual(missingJson.missingJsonEmails, ['c2@example.com']);

  // 4. Full, all owners, all valid JSON -> eligible, selects freshest successor (c2)
  const ready = evaluateOriginalMotherEviction({
    mother,
    members: [
      { id: 'u-mother', email: 'mother@example.com', role: 'account-owner' },
      { id: 'u-c1', email: 'c1@example.com', role: 'account-owner' },
      { id: 'u-c2', email: 'c2@example.com', role: 'account-owner' },
    ],
    children,
    seatAvailability: fullSeats,
    hasValidTeamJson: (c) => c.hasJson,
    tokenExpiresAt: (c) => c.exp,
  });
  assert.equal(ready.eligible, true);
  assert.equal(ready.originalMotherMember.id, 'u-mother');
  assert.equal(ready.successorChild.id, 'c2');
  assert.equal(ready.verifiedChildrenCount, 2);

  // 5. Already evicted -> never triggers again on successor
  const alreadyEvicted = evaluateOriginalMotherEviction({
    mother: { ...mother, originalMotherEvictedAt: '2026-12-11T00:00:00.000Z', email: 'c2@example.com' },
    members: [
      { id: 'u-c1', email: 'c1@example.com', role: 'account-owner' },
      { id: 'u-c2', email: 'c2@example.com', role: 'account-owner' },
    ],
    children,
    seatAvailability: fullSeats,
    hasValidTeamJson: (c) => c.hasJson,
  });
  assert.equal(alreadyEvicted.eligible, false);
  assert.equal(alreadyEvicted.code, 'original_mother_already_evicted');
  assert.equal(originalMotherIdentity({ email: 'c2@example.com', originalMotherEmail: 'mother@example.com' }).email, 'mother@example.com');
});
