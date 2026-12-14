import test from 'node:test';
import assert from 'node:assert/strict';
import { WebJoinSession } from '../session.js';

function session(onStep) {
  const track = { enabled: true };
  const stream = { getAudioTracks: () => [track] };
  const invite = { origin: 'https://relay.example', expiresAt: Math.floor(Date.now() / 1000) + 60 };
  return new WebJoinSession({ origin: 'https://relay.example', invite, stream, audioContext: {}, onStep });
}

test('connection steps are reported once each and a faulty listener cannot break the join', () => {
  const seen = [];
  const s = session((name) => seen.push(name));
  s._step('offer received');
  s._step('offer received');
  s._step('answer posted');
  assert.deepEqual(seen, ['offer received', 'answer posted']);
  const broken = session(() => { throw new Error('ui gone'); });
  assert.doesNotThrow(() => broken._step('ICE connected'));
});

test('a session without a step listener still works', () => {
  assert.doesNotThrow(() => session(undefined)._step('host authorized'));
});
