import { dist2d, DuelState, Entity, PlayerMeta, DT } from './types';
import { recalcPlayerStats } from './entity';
import type { Sim } from './sim';

const DUEL_COUNTDOWN = 3;
const DUEL_FORFEIT_DISTANCE = 60;

export function duelRequest(sim: Sim, targetPid: number, pid?: number): void {
  const r = sim.resolve(pid);
  const target = sim.players.get(targetPid);
  const targetE = sim.entities.get(targetPid);
  if (!r || !target || !targetE) return;
  if (targetPid === r.meta.entityId) return;
  if (sim.entityInDungeon(r.e, 'nythraxis_boss_arena') || sim.entityInDungeon(targetE, 'nythraxis_boss_arena')) {
    sim.error(r.meta.entityId, 'You cannot duel in Nythraxis Raid Arena.');
    return;
  }
  if (sim.duels.has(r.meta.entityId) || sim.duels.has(targetPid)) {
    sim.error(r.meta.entityId, 'A duel is already in progress.');
    return;
  }
  if (dist2d(r.e.pos, targetE.pos) > 30) {
    sim.error(r.meta.entityId, 'Target is too far away.');
    return;
  }
  if (sim.hasPendingSocialInvite(targetPid)) {
    sim.error(r.meta.entityId, `${target.name} already has a pending invitation.`);
    return;
  }
  sim.duelInvites.set(targetPid, { fromPid: r.meta.entityId, expires: sim.time + 30 });
  sim.emit({ type: 'duelRequest', fromPid: r.meta.entityId, fromName: r.meta.name, pid: targetPid });
  sim.emit({ type: 'log', text: `You have challenged ${target.name} to a duel.`, color: '#fa6', pid: r.meta.entityId });
}

export function duelAccept(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const invite = sim.duelInvites.get(r.meta.entityId);
  if (!invite || invite.expires < sim.time) {
    sim.error(r.meta.entityId, 'The challenge has expired.');
    return;
  }
  sim.duelInvites.delete(r.meta.entityId);
  const other = sim.players.get(invite.fromPid);
  if (!other) return;
  const otherE = sim.entities.get(invite.fromPid);
  if (!otherE || sim.entityInDungeon(r.e, 'nythraxis_boss_arena') || sim.entityInDungeon(otherE, 'nythraxis_boss_arena')) {
    sim.error(r.meta.entityId, 'You cannot duel in Nythraxis Raid Arena.');
    return;
  }
  if (sim.duels.has(invite.fromPid) || sim.duels.has(r.meta.entityId)) {
    sim.error(r.meta.entityId, 'A duel is already in progress.');
    return;
  }
  const duel: DuelState = { a: invite.fromPid, b: r.meta.entityId, state: 'countdown', timer: DUEL_COUNTDOWN };
  sim.duels.set(duel.a, duel);
  sim.duels.set(duel.b, duel);
  for (const dPid of [duel.a, duel.b]) {
    sim.emit({ type: 'duelCountdown', seconds: DUEL_COUNTDOWN, pid: dPid });
  }
}

export function duelDecline(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const invite = sim.duelInvites.get(r.meta.entityId);
  sim.duelInvites.delete(r.meta.entityId);
  if (invite) {
    sim.emit({ type: 'log', text: `${r.meta.name} declines your challenge.`, color: '#fa6', pid: invite.fromPid });
  }
}

export function updateDuels(sim: Sim): void {
  const seen = new Set<DuelState>();
  for (const duel of sim.duels.values()) {
    if (seen.has(duel)) continue;
    seen.add(duel);
    const ea = sim.entities.get(duel.a);
    const eb = sim.entities.get(duel.b);
    if (!ea || !eb) {
      endDuel(sim, duel, null);
      continue;
    }
    if (duel.state === 'countdown') {
      const before = Math.ceil(duel.timer);
      duel.timer -= DT;
      const after = Math.ceil(duel.timer);
      if (after < before && after > 0) {
        for (const dPid of [duel.a, duel.b]) sim.emit({ type: 'duelCountdown', seconds: after, pid: dPid });
      }
      if (duel.timer <= 0) {
        duel.state = 'active';
        for (const dPid of [duel.a, duel.b]) {
          sim.emit({ type: 'log', text: 'The duel has begun!', color: '#fa6', pid: dPid });
          sim.emit({ type: 'duelStart', pid: dPid });
        }
      }
      continue;
    }
    // forfeit by running away or dying to something else
    if (dist2d(ea.pos, eb.pos) > DUEL_FORFEIT_DISTANCE) {
      endDuel(sim, duel, null);
    } else if (ea.dead) {
      endDuel(sim, duel, duel.b);
    } else if (eb.dead) {
      endDuel(sim, duel, duel.a);
    }
  }
}

export function clearAurasFromSource(sim: Sim, target: Entity, sourceId: number): void {
  let statsDirty = false;
  for (let i = target.auras.length - 1; i >= 0; i--) {
    const a = target.auras[i];
    if (a.sourceId !== sourceId) continue;
    target.auras.splice(i, 1);
    sim.emit({ type: 'aura', targetId: target.id, name: a.name, gained: false });
    if (a.kind.startsWith('buff') || a.kind.startsWith('form')) statsDirty = true;
  }
  if (statsDirty && target.kind === 'player') {
    const meta = sim.players.get(target.id);
    if (meta) recalcPlayerStats(target, meta.cls, meta.equipment, sim.playerMods(meta));
  }
}

export function endDuel(sim: Sim, duel: DuelState, winnerPid: number | null): void {
  sim.duels.delete(duel.a);
  sim.duels.delete(duel.b);
  const aMeta = sim.players.get(duel.a);
  const bMeta = sim.players.get(duel.b);
  const ea = sim.entities.get(duel.a);
  const eb = sim.entities.get(duel.b);
  // stop the combatants from swinging at each other
  for (const e of [ea, eb]) {
    if (e) e.ccDr.clear();
    if (e && e.targetId !== null && (e.targetId === duel.a || e.targetId === duel.b)) {
      e.autoAttack = false;
    }
  }
  if (ea) clearAurasFromSource(sim, ea, duel.b);
  if (eb) clearAurasFromSource(sim, eb, duel.a);
  if (winnerPid !== null && aMeta && bMeta) {
    const winner = winnerPid === duel.a ? aMeta : bMeta;
    const loser = winnerPid === duel.a ? bMeta : aMeta;
    sim.emit({ type: 'duelEnd', winnerName: winner.name, loserName: loser.name });
  } else if (aMeta && bMeta) {
    for (const dPid of [duel.a, duel.b]) {
      sim.emit({ type: 'log', text: 'The duel has ended.', color: '#fa6', pid: dPid });
    }
  }
}

export function duelFor(sim: Sim, pid: number): DuelState | null {
  return sim.duels.get(pid) ?? null;
}
