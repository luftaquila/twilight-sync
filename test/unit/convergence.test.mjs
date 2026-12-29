// Several devices (engine model + projection) against the real server state,
// with a simplified apply: every scenario must stop uploading by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../helpers/engine.mjs';
import { SyncState, emptyState } from '../../server/lib/state.js';

const plain = x => JSON.parse(JSON.stringify(x));
const MAX_ROUNDS = 12;

function tab(id, space, extra = {}) {
  return { zenSyncId: id, zenWorkspace: space, entries: [{ url: `https://${id}.example/`, title: id }], index: 1, ...extra };
}

/** Moves the listed items into the listed order, leaving the others in place. */
function reorder(items, ids, idOf) {
  const rank = new Map(ids.map((id, i) => [id, i]));
  const slots = items.map((item, i) => (rank.has(idOf(item)) ? i : -1)).filter(i => i >= 0);
  const sorted = slots.map(i => items[i]).sort((a, b) => rank.get(idOf(a)) - rank.get(idOf(b)));
  slots.forEach((slot, i) => (items[slot] = sorted[i]));
}

class Device {
  constructor(name, { spaces, tabs = [] }) {
    this.name = name;
    this.withhold = new Set(); // remote deletions waiting for the user here
    this.failing = new Set(); // records that cannot be applied here
    this.sidebar = { spaces: spaces.map(uuid => ({ uuid, name: uuid, containerTabId: 0 })), tabs: structuredClone(tabs), folders: [], splitViewData: [] };
    const storeData = { version: 1, uploaded: {}, containers: {}, holds: {} };
    const TS = (this.TS = loadEngine(['util.js', 'project.js', 'model.js']));
    const win = { gZenWorkspaces: { getWorkspaces: () => this.sidebar.spaces } };
    TS.store = { data: () => storeData, save() {} };
    TS.sidebar = { collect: () => this.sidebar };
    TS.keys = { project: () => ({ records: [], pending: [] }) };
    TS.capture = { options: { normalTabs: true, shortcuts: true, keyMapping: 'physical' } };
    TS.env = {
      modules: { ContextualIdentityService: { getPublicIdentities: () => [], getPublicIdentityFromId: () => null } },
      primaryWindow: () => win,
      findElement: id => (this.sidebar.tabs.some(t => t.zenSyncId === id) ? { win, el: {} } : null),
    };
  }

  diff() {
    this.TS.model.invalidate();
    return plain(this.TS.model.computeChanges());
  }

  spaceIds() {
    return this.sidebar.spaces.map(s => s.uuid);
  }

  removeTab(id) {
    this.sidebar.tabs = this.sidebar.tabs.filter(t => t.zenSyncId !== id);
  }

  apply({ changed, removed }) {
    const { model } = this.TS;
    const deferred = [];
    for (const { id, kind, data } of changed) {
      if (this.failing.has(id)) {
        deferred.push(id);
        continue;
      }
      if (kind === 'space') {
        const space = this.sidebar.spaces.find(s => s.uuid === id);
        if (space) space.name = data.name;
        else this.sidebar.spaces.push({ uuid: id, name: data.name, containerTabId: 0 });
        reorder(this.sidebar.tabs, [...data.children, ...data.normalChildren], t => t.zenSyncId);
      } else if (kind === 'tab') {
        const next = tab(id, data.workspaceUuid, { entries: [{ url: data.url, title: data.title }], zenEssential: data.essential, pinned: data.pinned });
        const at = this.sidebar.tabs.findIndex(t => t.zenSyncId === id);
        if (at >= 0) this.sidebar.tabs[at] = next;
        else this.sidebar.tabs.push(next);
      } else if (kind === 'layout') {
        reorder(this.sidebar.spaces, data.spaces, s => s.uuid);
        for (const ids of Object.values(data.essentials)) reorder(this.sidebar.tabs, ids, t => t.zenSyncId);
      }
    }
    for (const r of changed) if (!deferred.includes(r.id)) model.noteApplied(r.id, { kind: r.kind, data: r.data });
    for (const id of removed) {
      if (this.withhold.has(id)) {
        deferred.push(id);
        continue;
      }
      this.sidebar.spaces = this.sidebar.spaces.filter(s => s.uuid !== id);
      this.removeTab(id);
      model.noteApplied(id, null);
    }
    model.defer(deferred);
  }

  /** The user answers the deletion prompt for a space. */
  answer(id, remove) {
    this.withhold.delete(id);
    if (remove) this.sidebar.spaces = this.sidebar.spaces.filter(s => s.uuid !== id);
    this.TS.model.noteApplied(id, null);
  }
}

function fleet(...devices) {
  const server = new SyncState(emptyState(), { onChange() {} });
  let writes = 0;
  const put = (device, { changed, deleted }) => {
    const result = server.put({ records: changed, deleted }, device.name);
    device.TS.model.markUploaded({ records: changed, deleted });
    writes += result.changed.length + result.removed.length;
    if (result.changed.length || result.removed.length) {
      for (const other of devices) if (other !== device) other.apply(plain(result));
    }
  };
  return {
    server,
    record: id => server.state.records[id]?.data,
    put,
    /** Lets every device upload until nobody has anything left; returns the write count. */
    settle(label) {
      writes = 0;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        let busy = false;
        for (const device of devices) {
          const diff = device.diff();
          if (!diff.changed.length && !diff.deleted.length) continue;
          busy = true;
          put(device, diff);
        }
        if (!busy) return writes;
      }
      assert.fail(`${label}: still uploading after ${MAX_ROUNDS} rounds (${writes} writes)`);
    },
  };
}

const removeSpace = (device, id) => (device.sidebar.spaces = device.sidebar.spaces.filter(s => s.uuid !== id));

function trio(state) {
  const devices = ['A', 'B', 'C'].map(name => new Device(name, state));
  const net = fleet(...devices);
  net.settle('first sync');
  return [net, ...devices];
}

test('three devices left with one, two and three spaces by unanswered deletion prompts go quiet', () => {
  const [net, A, B, C] = trio({ spaces: ['s1', 's2', 's3'] });
  B.withhold.add('s2');
  C.withhold.add('s2').add('s3');
  removeSpace(A, 's2');
  removeSpace(A, 's3');
  net.settle('prompts open');
  assert.deepEqual([A.spaceIds(), B.spaceIds(), C.spaceIds()], [['s1'], ['s1', 's2'], ['s1', 's2', 's3']]);
  assert.deepEqual(plain(net.record('layout').spaces), ['s1']);

  // A real change made meanwhile still syncs.
  B.sidebar.spaces.push({ uuid: 's4', name: 's4', containerTabId: 0 });
  net.settle('new space while prompts are open');
  assert.deepEqual(plain(net.record('layout').spaces), ['s1', 's4']);

  // Confirmed on B: gone there. Declined on C: back everywhere.
  B.answer('s2', true);
  C.answer('s2', true);
  C.answer('s3', false);
  net.settle('prompts answered');
  for (const d of [A, B, C]) assert.deepEqual(d.spaceIds().sort(), ['s1', 's3', 's4'], d.name);
  assert.deepEqual(plain(net.record('layout').spaces).sort(), ['s1', 's3', 's4']);
});

test('two devices each holding back the other one\'s space deletion go quiet', () => {
  const [net, A, B] = trio({ spaces: ['s1', 's2', 's3'] });
  A.withhold.add('s3');
  B.withhold.add('s2');
  removeSpace(A, 's2');
  removeSpace(B, 's3');
  net.settle('crossed prompts');
  assert.deepEqual(plain(net.record('layout').spaces), ['s1']);
});

test('a space that cannot be created on one device does not start a layout fight', () => {
  const [net, A, B, C] = trio({ spaces: ['s1', 's2'] });
  C.failing.add('s3');
  A.sidebar.spaces.splice(1, 0, { uuid: 's3', name: 's3', containerTabId: 0 });
  net.settle('failed space');
  assert.deepEqual(plain(net.record('layout').spaces), ['s1', 's3', 's2']);
  assert.deepEqual(B.spaceIds(), ['s1', 's3', 's2']);
  // Reordering on the device that lacks it keeps the unknown space listed.
  C.sidebar.spaces.reverse();
  net.settle('reorder without the space');
  assert.deepEqual(plain(net.record('layout').spaces).sort(), ['s1', 's2', 's3']);
  assert.deepEqual(A.spaceIds().filter(id => id !== 's3'), ['s2', 's1']);
});

test('withheld tab deletions do not start a fight over the open-tab order or the essentials', () => {
  const tabs = [tab('e1', null, { zenEssential: true }), tab('e2', null, { zenEssential: true }), ...['n1', 'n2', 'n3'].map(id => tab(id, 's1'))];
  const [net, A, B, C] = trio({ spaces: ['s1'], tabs });
  B.withhold.add('n1').add('n2').add('e2');
  for (const id of ['n1', 'n2', 'e2']) A.removeTab(id);
  net.settle('withheld tabs');
  assert.deepEqual(plain(net.record('s1').normalChildren), ['n3']);
  assert.deepEqual(plain(net.record('layout').essentials), { default: ['e1'] });
  assert.equal(B.sidebar.tabs.length, 5);
  assert.equal(C.sidebar.tabs.length, 2);
});

test('a synced tab showing a page that cannot sync keeps its place without a fight', () => {
  const [net, A, B] = trio({ spaces: ['s1'], tabs: ['n1', 'n2', 'n3'].map(id => tab(id, 's1')) });
  A.sidebar.tabs[1].entries = [{ url: 'about:config', title: '' }];
  assert.equal(net.settle('about: page'), 0);
  assert.deepEqual(plain(net.record('s1').normalChildren), ['n1', 'n2', 'n3']);
  assert.equal(B.sidebar.tabs.length, 3);
});

test('a move that fails to apply on one device does not start a fight over both spaces', () => {
  const [net, A, , C] = trio({ spaces: ['s1', 's2'], tabs: [tab('n1', 's1'), tab('n2', 's1')] });
  C.failing.add('n1');
  A.sidebar.tabs[0].zenWorkspace = 's2';
  net.settle('failed move');
  assert.deepEqual(plain(net.record('s1').normalChildren), ['n2']);
  assert.deepEqual(plain(net.record('s2').normalChildren), ['n1']);
  assert.equal(C.sidebar.tabs.find(t => t.zenSyncId === 'n1').zenWorkspace, 's1');
});

test('deletions held for confirmation stay listed, and leave the lists once sent', () => {
  const [net, A, B] = trio({ spaces: ['s1'], tabs: ['n1', 'n2', 'n3'].map(id => tab(id, 's1')) });
  A.removeTab('n1');
  A.removeTab('n2');
  // The outbound guard: everything except the deletions uploads.
  const { deleted } = A.diff();
  assert.deepEqual(deleted.sort(), ['n1', 'n2']);
  A.TS.model.holdDeletions(deleted);
  for (let i = 0; i < 4; i++) {
    for (const d of [A, B]) {
      const { changed } = d.diff();
      assert.deepEqual(changed, [], `${d.name} uploads while the question is open`);
    }
  }
  // Confirmed: the deletions go alone, the list follows.
  net.put(A, { changed: [], deleted });
  A.TS.model.holdDeletions([]);
  net.settle('after the confirmation');
  assert.deepEqual(plain(net.record('s1').normalChildren), ['n3']);
  assert.deepEqual(B.sidebar.tabs.map(t => t.zenSyncId), ['n3']);
});

test('ordinary reorders, moves and deletions still reach every device', () => {
  const [net, A, B, C] = trio({ spaces: ['s1', 's2', 's3'], tabs: ['n1', 'n2', 'n3', 'n4'].map(id => tab(id, 's1')) });
  A.sidebar.spaces.reverse();
  net.settle('space order');
  B.sidebar.tabs.unshift(B.sidebar.tabs.pop());
  net.settle('tab order');
  C.sidebar.tabs.find(t => t.zenSyncId === 'n2').zenWorkspace = 's2';
  net.settle('move');
  A.removeTab('n3');
  removeSpace(A, 's3');
  net.settle('deletions');
  for (const d of [A, B, C]) {
    assert.deepEqual(d.spaceIds(), ['s2', 's1'], d.name);
    const inSpace = s => d.sidebar.tabs.filter(t => t.zenWorkspace === s).map(t => t.zenSyncId);
    assert.deepEqual([inSpace('s1'), inSpace('s2')], [['n4', 'n1'], ['n2']], d.name);
  }
  assert.deepEqual(plain(net.record('layout').spaces), ['s2', 's1']);
  assert.deepEqual(plain(net.record('s1').normalChildren), ['n4', 'n1']);
});
