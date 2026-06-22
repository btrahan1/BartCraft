import { DUNGEONS, DUNGEON_LIST, MOBS, dungeonAt, instanceOrigin, DUNGEON_X_THRESHOLD } from './data';
import { createMob, createGroundObject } from './entity';
import { dist2d, Entity, InstanceSlot, PlayerMeta } from './types';
import type { Sim } from './sim';

const INSTANCE_EMPTY_TIMEOUT = 300;
const DOOR_TRIGGER_RADIUS = 2.0;
const NYTHRAXIS_BOSS_ID = 'nythraxis_scourge_of_thornpeak';

const RAID_ALLOWED_DUNGEON_IDS = new Set(['nythraxis_crypt', 'nythraxis_boss_arena']);
const RAID_REQUIRED_DUNGEON_IDS = new Set(['nythraxis_boss_arena']);
const NYTHRAXIS_CRYPT_QUESTS = new Set([
  'q_nythraxis_sealed_crypt',
  'q_nythraxis_bound_guardian',
]);

export function instanceKeyFor(sim: Sim, pid: number): string {
  const party = sim.partyOf(pid);
  return party ? `party:${party.id}` : `solo:${pid}`;
}

export function instanceOriginOf(sim: Sim, inst: InstanceSlot): { x: number; z: number } {
  return instanceOrigin(DUNGEONS[inst.dungeonId].index, inst.slot);
}

export function isRaidLocked(sim: Sim, meta: PlayerMeta, dungeonId: string): boolean {
  const until = meta.raidLockouts.get(dungeonId) ?? 0;
  if (until <= sim.lockoutNowMs()) {
    meta.raidLockouts.delete(dungeonId);
    return false;
  }
  return true;
}

export function nythraxisInstanceSealed(sim: Sim, inst: InstanceSlot): boolean {
  for (const id of inst.mobIds) {
    const e = sim.entities.get(id);
    if (e && e.templateId === NYTHRAXIS_BOSS_ID && !e.dead && e.inCombat
      && e.nythraxis && e.nythraxis.phase !== 'dead') return true;
  }
  return false;
}

export function updateDoorTriggers(sim: Sim, p: Entity): void {
  if (p.kind !== 'player') return;
  if (p.pos.x > DUNGEON_X_THRESHOLD) {
    // inside: walking into the exit portal climbs back out
    for (const inst of sim.instances) {
      if (inst.exitId === null) continue;
      const exit = sim.entities.get(inst.exitId);
      if (exit && dist2d(p.pos, exit.pos) < DOOR_TRIGGER_RADIUS) {
        sim.leaveDungeon(p.id);
        return;
      }
    }
  }
  if (sim.dungeonDoorIds === null) {
    sim.dungeonDoorIds = [];
    for (const e of sim.entities.values()) {
      if (e.templateId === 'dungeon_door') sim.dungeonDoorIds.push(e.id);
    }
  }
  for (const doorId of sim.dungeonDoorIds) {
    const door = sim.entities.get(doorId);
    if (door && door.dungeonId && dist2d(p.pos, door.pos) < DOOR_TRIGGER_RADIUS) {
      sim.enterDungeon(door.dungeonId, p.id);
      return;
    }
  }
}

export function canEnterNythraxisCrypt(meta: PlayerMeta): boolean {
  for (const questId of NYTHRAXIS_CRYPT_QUESTS) {
    const qp = meta.questLog.get(questId);
    if (qp && (qp.state === 'active' || qp.state === 'ready')) return true;
    if (meta.questsDone.has(questId)) return true;
  }
  return false;
}

export function canEnterNythraxisRaid(meta: PlayerMeta): boolean {
  return meta.questsDone.has('q_nythraxis_bound_guardian');
}

export function enterDungeon(sim: Sim, dungeonId: string, pid?: number): void {
  const r = sim.resolve(pid);
  const dungeon = DUNGEONS[dungeonId];
  if (!r || !dungeon || r.e.dead) return;
  const party = sim.partyOf(r.meta.entityId);
  const raidAllowed = RAID_ALLOWED_DUNGEON_IDS.has(dungeonId);
  const raidRequired = RAID_REQUIRED_DUNGEON_IDS.has(dungeonId);
  if (party?.raid && !raidAllowed) {
    sim.error(r.meta.entityId, 'Raid groups cannot enter standard dungeons.');
    return;
  }
  if (!party?.raid && raidRequired) {
    sim.error(r.meta.entityId, 'You must convert your party to a raid group first.');
    return;
  }
  if (dungeonId === 'nythraxis_boss_arena' && !canEnterNythraxisRaid(r.meta)) {
    sim.error(r.meta.entityId, 'The royal door is sealed to you.');
    return;
  }
  if (dungeonId === 'nythraxis_boss_arena' && isRaidLocked(sim, r.meta, dungeonId)) {
    sim.error(r.meta.entityId, 'You are locked to Nythraxis Raid Arena.');
    return;
  }
  if (dungeonId === 'nythraxis_boss_arena') {
    const engaged = sim.instances.find((i) => i.dungeonId === dungeonId && i.partyKey === instanceKeyFor(sim, r.meta.entityId));
    if (engaged && nythraxisInstanceSealed(sim, engaged)) {
      sim.error(r.meta.entityId, 'Nythraxis is engaged: the royal door has sealed shut.');
      return;
    }
  }
  const key = instanceKeyFor(sim, r.meta.entityId);
  let inst = sim.instances.find((i) => i.dungeonId === dungeonId && i.partyKey === key);
  if (!inst) {
    inst = sim.instances.find((i) => i.dungeonId === dungeonId && i.partyKey === null);
    if (!inst) { sim.error(r.meta.entityId, `All instances of ${dungeon.name} are busy. Try again soon.`); return; }
    claimInstance(sim, inst, key);
  }
  if (!party || party.members.length < dungeon.suggestedPlayers) {
    sim.emit({ type: 'log', text: `${dungeon.name} is meant for a full party of ${dungeon.suggestedPlayers}. Tread carefully.`, color: '#f96', pid: r.meta.entityId });
  }
  const origin = instanceOriginOf(sim, inst);
  const p = r.e;
  p.pos = sim.groundPos(origin.x + dungeon.entry.x, origin.z + dungeon.entry.z);
  p.prevPos = { ...p.pos };
  sim.rebucket(p);
  p.facing = 0;
  p.targetId = null;
  p.autoAttack = false;
  inst.emptyFor = 0;
  sim.emit({ type: 'log', text: dungeon.enterText, color: '#b9f', pid: r.meta.entityId });
}

export function leaveDungeon(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r || r.e.dead) return;
  const p = r.e;
  const dungeon = dungeonAt(p.pos.x);
  if (!dungeon) return;
  if (dungeon.id === 'nythraxis_boss_arena') {
    const inst = sim.instances.find((i) => i.dungeonId === dungeon.id && i.partyKey === instanceKeyFor(sim, p.id));
    if (inst && nythraxisInstanceSealed(sim, inst)) {
      sim.error(r.meta.entityId, 'The royal door is sealed: Nythraxis must fall first.');
      return;
    }
  }
  p.pos = sim.groundPos(dungeon.doorPos.x, dungeon.doorPos.z - 4);
  p.prevPos = { ...p.pos };
  sim.rebucket(p);
  p.targetId = null;
  p.autoAttack = false;
  sim.emit({ type: 'log', text: dungeon.leaveText, color: '#b9f', pid: r.meta.entityId });
}

export function claimInstance(sim: Sim, inst: InstanceSlot, key: string): void {
  const dungeon = DUNGEONS[inst.dungeonId];
  inst.partyKey = key;
  inst.emptyFor = 0;
  const origin = instanceOriginOf(sim, inst);
  for (const spawn of dungeon.spawns) {
    const template = MOBS[spawn.mobId];
    const level = sim.rng.int(template.minLevel, template.maxLevel);
    const mob = createMob(sim.nextId++, template, level, sim.groundPos(origin.x + spawn.x, origin.z + spawn.z));
    mob.facing = Math.PI;
    mob.prevFacing = mob.facing;
    sim.addEntity(mob);
    inst.mobIds.push(mob.id);
  }
  for (const objDef of dungeon.objects ?? []) {
    const obj = createGroundObject(sim.nextId++, objDef.itemId, objDef.name, sim.groundPos(origin.x + objDef.x, origin.z + objDef.z));
    if (objDef.templateId) {
      obj.templateId = objDef.templateId;
      obj.dungeonId = objDef.dungeonId ?? null;
      obj.objectItemId = null;
      obj.lootable = true;
    }
    sim.addEntity(obj);
    inst.objectIds.push(obj.id);
  }
  const exit = createGroundObject(sim.nextId++, '', `${dungeon.name} Exit`, sim.groundPos(origin.x + dungeon.exitOffset.x, origin.z + dungeon.exitOffset.z));
  exit.templateId = 'dungeon_exit';
  exit.dungeonId = dungeon.id;
  exit.objectItemId = null;
  exit.lootable = true;
  sim.addEntity(exit);
  inst.exitId = exit.id;
}

export function freeInstance(sim: Sim, inst: InstanceSlot): void {
  for (const id of inst.mobIds) {
    if (!sim.entities.has(id)) continue;
    for (const meta of sim.players.values()) {
      const e = sim.entities.get(meta.entityId);
      if (e?.targetId === id) e.targetId = null;
      if (e?.comboTargetId === id) { e.comboTargetId = null; e.comboPoints = 0; }
    }
    sim.dropEntity(id);
  }
  for (const id of inst.objectIds) {
    if (sim.entities.has(id)) sim.dropEntity(id);
  }
  if (inst.exitId !== null) sim.dropEntity(inst.exitId);
  inst.partyKey = null;
  inst.mobIds = [];
  inst.objectIds = [];
  inst.exitId = null;
  inst.emptyFor = 0;
}

export function updateInstances(sim: Sim): void {
  if (sim.tickCount % 20 !== 0) return;
  for (const inst of sim.instances) {
    if (inst.partyKey === null) continue;
    const origin = instanceOriginOf(sim, inst);
    let occupied = false;
    for (const meta of sim.players.values()) {
      const e = sim.entities.get(meta.entityId);
      if (e && Math.abs(e.pos.x - origin.x) < 120 && Math.abs(e.pos.z - origin.z) < 250) {
        occupied = true;
        break;
      }
    }
    if (occupied) {
      inst.emptyFor = 0;
    } else {
      inst.emptyFor += 1;
      if (inst.emptyFor >= INSTANCE_EMPTY_TIMEOUT) freeInstance(sim, inst);
    }
  }
}
