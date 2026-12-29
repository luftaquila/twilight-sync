/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * twilight-sync engine — model: projections vs. the uploaded baseline.
 *
 * Container identity follows Zen's ZenSpacesSyncModel (userContextId → guid,
 * Firefox's default containers as "builtin-N"), except that a low id alone
 * does not make a container a default one (isBuiltin). Change detection:
 *   - a record is CHANGED when its hard digest differs from the baseline, or
 *     its soft digest (tab title / icon) differs within SETTLE_MS of a hard
 *     change made here (so the title that arrives after a navigation still
 *     syncs, but live title churn never does)
 *   - a baseline id is DELETED only when its owning local object is confirmed
 *     absent — never because a projection skipped it this cycle
 * Echo prevention is stateless: applying a remote record stores the incoming
 * digests as the baseline, so a faithful materialization diffs to nothing and
 * a divergent one re-uploads local truth (self-healing).
 */

"use strict";

(function (scope) {
  const TS = (scope.TS ||= {});

  const SETTLE_MS = 20000;
  const BUILTIN_CONTAINER_MAX = 4;
  const BUILTIN_GUID_PREFIX = "builtin-";
  const BUILTIN_CONTAINERS = {
    1: { l10nId: "user-context-personal2", name: "Personal", icon: "fingerprint", color: "blue" },
    2: { l10nId: "user-context-work2", name: "Work", icon: "briefcase", color: "orange" },
    3: { l10nId: "user-context-banking2", name: "Banking", icon: "dollar", color: "green" },
    4: { l10nId: "user-context-shopping2", name: "Shopping", icon: "cart", color: "pink" },
  };

  let cache = null;
  const settleUntil = new Map();
  // Ids whose remote change is unresolved here (see defer).
  const deferred = new Set();
  // Local deletions waiting for the user (see holdDeletions).
  let heldDeletions = new Set();
  // Unit tests drive the settle window through TS.now.
  const clock = () => (typeof TS.now === "function" ? TS.now() : Date.now());

  const util = () => TS.util;
  const store = () => TS.store.data();
  const CIS = () => TS.env.modules.ContextualIdentityService;

  /* Mark: container identity */

  // Zen's own Spaces sync keeps the same kind of userContextId → guid map
  // (zen-spaces-sync.json). Devices that synced through it share those guids
  // — built-in ones included, e.g. a "Work" container recreated as id 6 but
  // known everywhere as "builtin-2" — so they are adopted instead of minting
  // new ones; otherwise moving to Twilight Sync would duplicate containers.
  function nativeModel() {
    return TS.env?.modules?.ZenSpacesSyncModel || null;
  }

  function nativeGuidFor(id) {
    try {
      const guid = nativeModel()?.guidForContextId(id) || null;
      // Zen calls every low id built-in, so that answer carries no information.
      return builtinIdOf(guid) === id && !isBuiltin(id) ? null : guid;
    } catch (e) {
      return null;
    }
  }

  function builtinIdOf(guid) {
    if (typeof guid !== "string" || !guid.startsWith(BUILTIN_GUID_PREFIX)) {
      return null;
    }
    const id = Number(guid.slice(BUILTIN_GUID_PREFIX.length));
    return Number.isSafeInteger(id) && id > 0 && id <= BUILTIN_CONTAINER_MAX ? id : null;
  }

  /**
   * The low ids that are Firefox's default containers, decided once per
   * profile. A profile created without them (Zen's
   * zen.containers.create-default-identities) numbers the user's own
   * containers from 2, so on two devices the same low id can be two different
   * containers. Defaults show by an unnamed container or id 1; a low id that
   * already synced as a built-in stays one.
   */
  function builtinIds() {
    const data = store();
    if (!data.builtinContainers) {
      const low = (CIS()?.getPublicIdentities() || []).filter(i => i.userContextId <= BUILTIN_CONTAINER_MAX);
      const seeded = low.some(i => !i.name || i.userContextId === 1);
      const mapped = new Set(Object.values(data.containers));
      data.builtinContainers = low
        .map(i => i.userContextId)
        .filter(id => {
          const guid = `${BUILTIN_GUID_PREFIX}${id}`;
          return !(id in data.containers) && !mapped.has(guid) && (seeded || !!data.uploaded[guid]);
        });
      TS.store.save();
    }
    return data.builtinContainers;
  }

  /** Whether the container `id` is one of Firefox's defaults, renamed or not. */
  function isBuiltin(id) {
    if (id > BUILTIN_CONTAINER_MAX) {
      return false;
    }
    const identity = CIS()?.getPublicIdentityFromId(id);
    return !!identity && (!identity.name || builtinIds().includes(id));
  }

  /** Whether a local container other than `id` already answers to `guid`. */
  function guidClaimedElsewhere(guid, id) {
    const containers = store().containers;
    if (Object.entries(containers).some(([k, g]) => g === guid && Number(k) !== id)) {
      return true;
    }
    // An existing built-in container is "builtin-N" by its own id.
    const builtin = builtinIdOf(guid);
    return (
      builtin !== null &&
      builtin !== id &&
      !(builtin in containers) &&
      isBuiltin(builtin)
    );
  }

  function guidForContextId(userContextId, { create = false } = {}) {
    const id = Number(userContextId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return null;
    }
    const data = store();
    if (!CIS()?.getPublicIdentityFromId(id)) {
      // A space or tab still pointing at a deleted container.
      if (id in data.containers) {
        delete data.containers[id];
        TS.store.save();
      }
      return null;
    }
    const existing = data.containers[id];
    if (existing) {
      return existing;
    }
    if (isBuiltin(id)) {
      return `${BUILTIN_GUID_PREFIX}${id}`;
    }
    const native = nativeGuidFor(id);
    if (native && !guidClaimedElsewhere(native, id)) {
      data.containers[id] = native;
      TS.store.save();
      return native;
    }
    if (!create) {
      return null;
    }
    const guid = Services.uuid.generateUUID().toString().slice(1, -1);
    data.containers[id] = guid;
    TS.store.save();
    return guid;
  }

  function contextIdForGuid(guid) {
    if (typeof guid !== "string" || !guid) {
      return null;
    }
    const data = store();
    for (const [id, mapped] of Object.entries(data.containers)) {
      if (mapped === guid) {
        const contextId = Number(id);
        if (CIS()?.getPublicIdentityFromId(contextId)) {
          return contextId;
        }
        delete data.containers[id];
        TS.store.save();
        return null;
      }
    }
    const builtin = builtinIdOf(guid);
    if (builtin !== null && !(builtin in data.containers) && isBuiltin(builtin)) {
      return builtin;
    }
    // Known only to Zen's own sync on this profile (e.g. a built-in container
    // recreated under a new id): take its mapping over.
    let native = null;
    try {
      native = nativeModel()?.contextIdForGuid(guid) ?? null;
    } catch (e) {
      native = null;
    }
    if (
      native !== null &&
      native !== builtin && // by its low id alone, see nativeGuidFor
      !(native in data.containers) &&
      CIS()?.getPublicIdentityFromId(native)
    ) {
      data.containers[native] = guid;
      TS.store.save();
      return native;
    }
    return null;
  }

  function registerContainerGuid(guid, userContextId) {
    store().containers[userContextId] = guid;
    TS.store.save();
  }

  /**
   * contextIdForGuid, creating a default container this profile lacks. An
   * unrenamed default has no record of its own, so a space or tab can name one
   * that nothing else announced. The new container is not uploaded either
   * until the user renames it.
   * @returns {number|null}
   */
  function ensureBuiltinContainer(guid) {
    const existing = contextIdForGuid(guid);
    if (existing !== null) {
      return existing;
    }
    const preset = BUILTIN_CONTAINERS[builtinIdOf(guid)];
    if (!preset) {
      return null;
    }
    let name = "";
    try {
      name = CIS().formatContextLabel(preset.l10nId);
    } catch (e) {
      // The English name below.
    }
    name ||= preset.name;
    // Decide about the existing containers before adding this one.
    builtinIds();
    const identity = CIS().create(name, preset.icon, preset.color);
    (store().synthesizedContainers ||= {})[guid] = name;
    registerContainerGuid(guid, identity.userContextId);
    return identity.userContextId;
  }

  /** Containers with a record: unrenamed defaults have none, made here or not. */
  function syncedIdentities() {
    const data = store();
    return (CIS()?.getPublicIdentities() || []).filter(
      i => i.name && data.synthesizedContainers?.[data.containers[i.userContextId]] !== i.name
    );
  }

  /**
   * One-time switch, per profile, to Zen's own container guids for containers
   * this profile had already named itself before they were adopted
   * (pre-release builds of Twilight Sync minted fresh guids). The old guid is
   * then confirmed absent and deleted everywhere, the adopted one uploaded
   * with every space and tab that uses the container. Returns the
   * userContextIds that switched.
   */
  function adoptNativeContainerGuids() {
    const data = store();
    if (data.nativeContainersAdopted) {
      return [];
    }
    const changed = [];
    for (const identity of CIS()?.getPublicIdentities() || []) {
      const id = identity.userContextId;
      if (isBuiltin(id)) {
        continue;
      }
      const native = nativeGuidFor(id);
      if (native && data.containers[id] !== native && !guidClaimedElsewhere(native, id)) {
        data.containers[id] = native;
        changed.push(id);
      }
    }
    data.nativeContainersAdopted = true;
    TS.store.save();
    if (changed.length) {
      invalidate();
    }
    return changed;
  }

  /**
   * An incoming container nobody here knows may still be one this profile has
   * under a guid it never shared: same name, icon and color, not built-in,
   * unknown to Zen's own sync, its current guid neither uploaded from here nor
   * part of the incoming batch. That container takes the incoming guid
   * instead of a duplicate being created (two devices that each made "Work").
   *
   * @param {string} guid - the incoming guid (contextIdForGuid found nothing)
   * @param {{name: string, icon: string, color: string}} incoming
   * @param {Set<string>} batchGuids - every container guid in the batch
   * @returns {number|null} the userContextId now mapped to `guid`
   */
  function adoptMatchingContainer(guid, { name, icon, color }, batchGuids) {
    const data = store();
    for (const identity of CIS()?.getPublicIdentities() || []) {
      const id = identity.userContextId;
      if (isBuiltin(id) || identity.name !== name) {
        continue;
      }
      if ((identity.icon || "") !== (icon || "") || (identity.color || "") !== (color || "")) {
        continue;
      }
      const mapped = data.containers[id];
      if (mapped && (data.uploaded[mapped] || batchGuids.has(mapped) || data.synthesizedContainers?.[mapped])) {
        continue;
      }
      if (nativeGuidFor(id)) {
        continue;
      }
      data.containers[id] = guid;
      TS.store.save();
      invalidate();
      return id;
    }
    return null;
  }

  function forgetContainerGuid(guid) {
    const data = store();
    delete data.synthesizedContainers?.[guid];
    for (const [id, mapped] of Object.entries(data.containers)) {
      if (mapped === guid) {
        delete data.containers[id];
        TS.store.save();
        return;
      }
    }
  }

  /* Mark: projection */

  function options() {
    return TS.capture?.options || { normalTabs: true, shortcuts: true, keyMapping: "physical" };
  }

  function current() {
    if (cache) {
      return cache;
    }
    const data = store();
    const opts = options();
    const sidebar = TS.sidebar.collect();
    const { map, pending } = TS.project.build(sidebar, {
      options: opts,
      guidForContextId,
      containerIdentities: syncedIdentities,
      liveFolderData: id => TS.env.modules.ZenLiveFoldersManager?.getSyncableFolderData(id) ?? null,
      holds: data.holds,
      keys: TS.keys.project(data.uploaded, !!opts.shortcuts),
      baseLists: id => data.uploaded[id]?.x || null,
      isDeferred: id => deferred.has(id),
      isLeaving: id => {
        const base = data.uploaded[id];
        return !!base && !heldDeletions.has(id) && confirmAbsent(id, base);
      },
    });
    const digests = new Map();
    for (const [id, rec] of map) {
      digests.set(id, {
        h: util().hardDigest(rec.kind, rec.data),
        s: util().softDigest(rec.kind, rec.data),
      });
    }
    cache = { map, pending, digests, sidebar };
    return cache;
  }

  function invalidate() {
    cache = null;
  }

  /* Mark: baseline */

  /** The ordered id lists of a record, kept in its baseline entry as `x`. */
  function listsOf(kind, data) {
    const K = util().RECORD_KINDS;
    const ids = list => (Array.isArray(list) ? [...list] : []);
    switch (kind) {
      case K.SPACE:
        return { children: ids(data?.children), normalChildren: ids(data?.normalChildren) };
      case K.FOLDER:
        return { children: ids(data?.children) };
      case K.LAYOUT: {
        const essentials = {};
        for (const [key, list] of Object.entries(data?.essentials || {})) {
          essentials[key] = ids(list);
        }
        return { spaces: ids(data?.spaces), essentials };
      }
      default:
        return null;
    }
  }

  function entryFor(kind, data) {
    const entry = {
      k: kind,
      h: util().hardDigest(kind, data),
      s: util().softDigest(kind, data),
    };
    if (kind === util().RECORD_KINDS.TAB) {
      entry.p = !!(data?.pinned || data?.essential);
    } else if (kind === util().RECORD_KINDS.KEY) {
      // Kept whole: the default-equivalence check needs the binding.
      entry.x = data;
    } else {
      // Echoed where this device can't speak for an item (project.js).
      const lists = listsOf(kind, data);
      if (lists) {
        entry.x = lists;
      }
    }
    return entry;
  }

  /**
   * Confirms the local object owning `id` is really gone (the deletion
   * invariant). Anything uncertain answers false.
   */
  function confirmAbsent(id, entry) {
    const K = util().RECORD_KINDS;
    try {
      switch (entry.k) {
        case K.LAYOUT:
          return false;
        case K.KEY:
          // keys.project() already turned "can't tell" into pending and
          // default-equivalent into present.
          return true;
        case K.CONTAINER: {
          const mapped = contextIdForGuid(id);
          return mapped === null || !CIS()?.getPublicIdentityFromId(mapped);
        }
        case K.SPACE: {
          const win = TS.env.primaryWindow();
          return !!win && !win.gZenWorkspaces.getWorkspaces().some(s => s.uuid === id);
        }
        default: {
          // tab / folder / split: the record id is the element id, in any
          // synced window.
          return !!TS.env.primaryWindow() && !TS.env.findElement(id);
        }
      }
    } catch (e) {
      return false;
    }
  }

  /**
   * @returns {{changed: Array<{id, kind, data}>, deleted: Array<string>}}
   */
  function computeChanges() {
    const K = util().RECORD_KINDS;
    const { map, pending, digests } = current();
    const uploaded = store().uploaded;
    const opts = options();
    const now = clock();
    const changed = [];
    for (const [id, rec] of map) {
      const digest = digests.get(id);
      const base = uploaded[id];
      if (!base || base.k !== rec.kind || base.h !== digest.h) {
        changed.push({ id, kind: rec.kind, data: rec.data });
        settleUntil.set(id, now + SETTLE_MS);
      } else if (base.s !== digest.s && (settleUntil.get(id) || 0) > now) {
        changed.push({ id, kind: rec.kind, data: rec.data });
      }
    }
    const deleted = [];
    for (const [id, base] of Object.entries(uploaded)) {
      if (map.has(id) || pending.has(id)) {
        continue;
      }
      if (base.k === K.TAB && !base.p && !opts.normalTabs) {
        continue;
      }
      if (base.k === K.KEY && !opts.shortcuts) {
        continue;
      }
      if (confirmAbsent(id, base)) {
        deleted.push(id);
      }
    }
    for (const [id, until] of settleUntil) {
      if (until <= now) {
        settleUntil.delete(id);
      }
    }
    return { changed, deleted };
  }

  /**
   * A deletion the server has: the ids leave the baseline and its lists. A
   * list that still named one then differs from the server's copy, so the next
   * diff uploads it without the id.
   * @returns {boolean} whether a list changed
   */
  function forget(ids) {
    const uploaded = store().uploaded;
    const gone = new Set(ids);
    const K = util().RECORD_KINDS;
    const listKinds = new Set([K.SPACE, K.FOLDER, K.LAYOUT]);
    for (const id of gone) {
      delete uploaded[id];
      deferred.delete(id);
    }
    let pruned = false;
    const prune = lists => {
      for (const [key, value] of Object.entries(lists || {})) {
        if (!Array.isArray(value)) {
          prune(value);
        } else if (value.some(id => gone.has(id))) {
          lists[key] = value.filter(id => !gone.has(id));
          pruned = true;
        }
      }
    };
    for (const entry of Object.values(uploaded)) {
      if (listKinds.has(entry.k)) {
        prune(entry.x);
      }
    }
    return pruned;
  }

  /**
   * Server acknowledged a put: the baseline advances from the SENT payload.
   * @returns {boolean} whether a list has to follow the deletions
   */
  function markUploaded({ records = [], deleted = [] }) {
    const uploaded = store().uploaded;
    for (const record of records) {
      if (record?.id && record.kind) {
        uploaded[record.id] = entryFor(record.kind, record.data);
        deferred.delete(record.id);
      }
    }
    const pruned = deleted.length > 0 && forget(deleted);
    TS.store.save();
    return pruned;
  }

  /** An incoming record was applied: its digests become the baseline. */
  function noteApplied(id, record) {
    if (!record) {
      forget([id]);
    } else {
      store().uploaded[id] = entryFor(record.kind, record.data);
      deferred.delete(id);
    }
    settleUntil.delete(id);
    TS.store.save();
  }

  /**
   * Remote changes that did not take effect here (failed, or a deletion
   * waiting for the user): lists follow the baseline for these ids until they
   * are applied, uploaded or deleted.
   */
  function defer(ids) {
    for (const id of ids) {
      deferred.add(id);
    }
  }

  /**
   * Local deletions held back until the user confirms them; replaces the
   * previous set. Lists keep naming them meanwhile.
   * @returns {boolean} whether the set changed
   */
  function holdDeletions(ids) {
    const next = new Set(ids);
    if (next.size === heldDeletions.size && [...next].every(id => heldDeletions.has(id))) {
      return false;
    }
    heldDeletions = next;
    invalidate();
    return true;
  }

  /** Whether a soft (title/icon) change of this record would upload now. */
  function wantsSoftUpdate(id) {
    if (!id) {
      return false;
    }
    return !store().uploaded[id] || (settleUntil.get(id) || 0) > clock();
  }

  function dropBaseline(id) {
    delete store().uploaded[id];
    TS.store.save();
  }

  /** Forget all shortcut baselines so the server's keymap re-applies here. */
  function dropKeyBaselines() {
    const uploaded = store().uploaded;
    for (const id of Object.keys(uploaded)) {
      if (uploaded[id]?.k === util().RECORD_KINDS.KEY) {
        delete uploaded[id];
      }
    }
    TS.store.save();
  }

  TS.model = {
    SETTLE_MS,
    guidForContextId,
    contextIdForGuid,
    registerContainerGuid,
    ensureBuiltinContainer,
    forgetContainerGuid,
    adoptNativeContainerGuids,
    adoptMatchingContainer,
    current,
    invalidate,
    computeChanges,
    markUploaded,
    noteApplied,
    defer,
    holdDeletions,
    wantsSoftUpdate,
    dropBaseline,
    dropKeyBaselines,
    entryFor,
    hardDigest: (kind, data) => util().hardDigest(kind, data),
    uploaded: () => store().uploaded,
    uploadedEntry: id => store().uploaded[id] || null,
    uploadedIds: () => Object.keys(store().uploaded),
    getGeneration: () => store().generation || null,
    setGeneration(generation) {
      store().generation = generation;
      TS.store.save();
    },
    resetBaseline() {
      const data = store();
      data.uploaded = {};
      data.holds = {};
      delete data.generation;
      settleUntil.clear();
      deferred.clear();
      heldDeletions = new Set();
      TS.store.save();
    },
    getHolds: () => store().holds,
    setHold(tabId, hold) {
      store().holds[tabId] = hold;
      TS.store.save();
    },
    dropHold(tabId) {
      const data = store();
      if (tabId in data.holds) {
        delete data.holds[tabId];
        TS.store.save();
        return true;
      }
      return false;
    },
  };
})(this);
