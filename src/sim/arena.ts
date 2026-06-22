import {
  ABILITIES, ARENA_SLOT_COUNT, CLASSES, arenaOrigin, DUNGEON_X_THRESHOLD, isArenaPos, abilitiesKnownAt
} from './data';
import { ARENA_SPAWN_A, ARENA_SPAWN_B, ARENA_SPAWNS_A_2v2, ARENA_SPAWNS_B_2v2 } from './dungeon_layout';
import { recalcPlayerStats } from './entity';
import { cloneAllocation, computeTalentModifiers, defaultBuild, talentPointsAtLevel, TalentModifiers } from './content/talents';
import { AUGMENTS_BY_ID, eligibleAugments, tierForWave, POWERUPS, POWERUPS_BY_ID, AugmentDef, AugmentTier, AugmentSpecial, PowerupDef } from './content/augments';
import { Rng } from './rng';
import { dist2d, angleTo, emptyMoveInput, MELEE_RANGE, DT, ArenaFormat, ArenaStanding, ArenaCombatant, PlayerClass } from './types';
import type { Sim, ArenaQueueUnit, ArenaMatch, FiestaState, FiestaPowerup } from './sim';
import type { Entity, PlayerMeta } from './types';

export const ARENA_COUNTDOWN = 5; // gates pre-fight: heal up, no swings land yet
export const ARENA_RETURN_DELAY = 5; // aftermath: hold on the sands before going home
export const ARENA_MAX_DURATION = 150; // seconds; a stalling match resolves on hp%
export const ARENA_BASE_RATING = 1500; // every character starts here, unranked
export const ARENA_MIN_RATING = 100; // a rating floor so a losing streak can't go absurd
export const ARENA_K_FACTOR = 32; // Elo sensitivity per match
export const ARENA_LADDER_SIZE = 10; // live online standings shipped to clients

export const FIESTA_COUNTDOWN = 5;
export const FIESTA_SCORE_LIMIT = 15; // first team to this many takedowns wins
export const FIESTA_MAX_DURATION = 360; // hard cap (s); highest score wins, ties = draw
export const FIESTA_TOTAL_WAVES = 3; // augment waves
export const FIESTA_WAVE_INTERVAL = 50; // s of active play between augment waves
export const FIESTA_FIRST_WAVE_AT = 8; // s into the fight the first wave opens
export const FIESTA_RESPAWN_BASE = 3; // s for a first death
export const FIESTA_RESPAWN_PER_DEATH = 1.2; // each prior death lengthens your next wait
export const FIESTA_RESPAWN_PER_MINUTE = 1.5; // and the bout dragging on lengthens it too
export const FIESTA_RESPAWN_MAX = 14; // cap so it never feels hopeless
export const FIESTA_RING_CX = 0; // ring centre (instance-local) - the arena dais
export const FIESTA_RING_CZ = 2;
export const FIESTA_RING_START = 22; // radius covering both teams' spawns
export const FIESTA_RING_MIN = 6; // fully-closed radius
export const FIESTA_RING_DPS_PCT = 0.06; // max-hp fraction per second taken outside the ring
export const FIESTA_RING_SHRINK_RATE = 0.6; // yards/s the radius eases toward its target
export const FIESTA_POWERUP_FIRST = 12; // s into the bout before the first power-up
export const FIESTA_POWERUP_INTERVAL = 16; // s between power-up spawn attempts
export const FIESTA_POWERUP_TELEGRAPH = 5; // s of "spawning" warning before it's grabbable
export const FIESTA_POWERUP_TTL = 18; // s a ready power-up waits to be grabbed
export const FIESTA_POWERUP_RADIUS = 2; // grab radius
export const FIESTA_POWERUP_MAX = 3; // concurrent power-ups on the field
export const FIESTA_STANDARD_LEVEL = 20; // everyone fights at this level, balanced

// Standard Elo. Returns the points the winner gains (and the loser loses) for
// an outright result; a draw moves each toward its expected score by half.
export function eloDelta(winnerRating: number, loserRating: number, score = 1): number {
  const expected = 1 / (1 + 10 ** ((loserRating - winnerRating) / 400));
  return Math.round(ARENA_K_FACTOR * (score - expected));
}

export function arenaQueueJoin(sim: Sim, pidOrFormat?: number | ArenaFormat, format: ArenaFormat = '1v1'): void {
  let pid: number | undefined;
  let fmt: ArenaFormat = format;
  if (typeof pidOrFormat === 'string') { fmt = pidOrFormat; pid = undefined; }
  else { pid = pidOrFormat; }
  const r = sim.resolve(pid);
  if (!r) return;
  const id = r.meta.entityId;
  if (isArenaQueued(sim, id)) {
    const currentFmt = arenaQueuedFormat(sim, id);
    if (currentFmt !== fmt) {
      sim.error(id, `You are already in the ${currentFmt} queue. Leave it before queueing for ${fmt}.`);
      return;
    }
    const position = arenaQueuePosition(sim, id, fmt);
    sim.emit({ type: 'arenaQueued', position, format: fmt, pid: id });
    return;
  }
  if (sim.arenaMatches.has(id)) { sim.error(id, 'You are already in an arena match.'); return; }
  if (r.e.dead) { sim.error(id, 'You cannot queue for the arena while dead.'); return; }
  if (sim.duels.has(id)) { sim.error(id, 'You cannot queue while dueling.'); return; }
  if (sim.trades.has(id)) { sim.error(id, 'Finish your trade before queueing.'); return; }
  if (r.e.pos.x > DUNGEON_X_THRESHOLD) { sim.error(id, 'You cannot queue from inside an instance.'); return; }

  if (fmt === '1v1') {
    const party = sim.partyOf(id);
    if (party && party.members.length > 1) {
      sim.error(id, 'Leave your party before queueing for 1v1.');
      return;
    }
    sim.arenaQueue1v1.push(id);
    sim.emit({ type: 'arenaQueued', position: sim.arenaQueue1v1.length, format: '1v1', pid: id });
    sim.emit({ type: 'log', text: 'You join the Ashen Coliseum queue. Stand by for a worthy opponent…', color: '#ffa040', pid: id });
    return;
  }

  // 2v2 and Fiesta share the same team-formation + queueing path; only the
  // destination queue and the flavour text differ.
  const isFiesta = fmt === 'fiesta';
  const label = isFiesta ? 'Fiesta' : '2v2';
  const party = sim.partyOf(id);
  let unitPids: number[];
  if (!party || party.members.length === 1) {
    unitPids = [id];
  } else if (party.members.length === 2) {
    if (party.leader !== id) {
      sim.error(id, `Only the party leader may queue your team for ${label}.`);
      return;
    }
    unitPids = [...party.members];
  } else {
    sim.error(id, `${label} premade requires a party of exactly two.`);
    return;
  }
  for (const mPid of unitPids) {
    if (mPid === id) continue;
    const e = sim.entities.get(mPid);
    const mMeta = sim.players.get(mPid);
    if (!e || !mMeta) { sim.error(id, 'A party member is unavailable.'); return; }
    if (e.dead) { sim.error(id, `${mMeta.name} cannot queue while dead.`); return; }
    if (sim.arenaMatches.has(mPid)) { sim.error(id, `${mMeta.name} is already in an arena match.`); return; }
    if (isArenaQueued(sim, mPid)) { sim.error(id, `${mMeta.name} is already in the arena queue.`); return; }
    if (sim.duels.has(mPid)) { sim.error(id, `${mMeta.name} cannot queue while dueling.`); return; }
    if (sim.trades.has(mPid)) { sim.error(id, `${mMeta.name} must finish trading before queueing.`); return; }
    if (e.pos.x > DUNGEON_X_THRESHOLD) { sim.error(id, `${mMeta.name} cannot queue from inside an instance.`); return; }
  }
  const queue = isFiesta ? sim.arenaQueueFiesta : sim.arenaQueue2v2;
  const unit: ArenaQueueUnit = { pids: unitPids, rating: arenaTeamRating(sim, unitPids, '2v2') };
  queue.push(unit);
  const position = queue.reduce((n, u) => n + u.pids.length, 0);
  const joinText = isFiesta
    ? 'You join the 2v2 Fiesta queue. Get ready to PARTY…'
    : 'You join the Ashen Coliseum 2v2 queue. Stand by for opponents…';
  for (const mPid of unitPids) {
    sim.emit({ type: 'arenaQueued', position, format: fmt, pid: mPid });
    sim.emit({ type: 'log', text: joinText, color: isFiesta ? '#ff3df0' : '#ffa040', pid: mPid });
  }
}

export function arenaQueueLeave(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const id = r.meta.entityId;
  const fmt = arenaQueuedFormat(sim, id);
  const teamQueue = fmt === '2v2' ? sim.arenaQueue2v2 : fmt === 'fiesta' ? sim.arenaQueueFiesta : null;
  const unit = teamQueue ? teamQueue.find((u) => u.pids.includes(id)) : null;
  if (arenaDequeue(sim, id)) {
    sim.emit({ type: 'arenaUnqueued', pid: id });
    const leaveText = fmt === 'fiesta' ? 'You leave the 2v2 Fiesta queue.'
      : fmt === '2v2' ? 'You leave the Ashen Coliseum 2v2 queue.'
        : 'You leave the Ashen Coliseum queue.';
    sim.emit({ type: 'log', text: leaveText, color: '#ffa040', pid: id });
    if (unit) {
      const teamLeaveText = fmt === 'fiesta'
        ? 'Your team leaves the 2v2 Fiesta queue.'
        : 'Your team leaves the Ashen Coliseum 2v2 queue.';
      for (const mPid of unit.pids) {
        if (mPid === id) continue;
        sim.emit({ type: 'arenaUnqueued', pid: mPid });
        sim.emit({ type: 'log', text: teamLeaveText, color: '#ffa040', pid: mPid });
      }
    }
  }
}

export function isArenaQueued(sim: Sim, pid: number): boolean {
  return sim.arenaQueue1v1.includes(pid)
    || sim.arenaQueue2v2.some((u) => u.pids.includes(pid))
    || sim.arenaQueueFiesta.some((u) => u.pids.includes(pid));
}

export function arenaQueuedFormat(sim: Sim, pid: number): ArenaFormat | null {
  if (sim.arenaQueue1v1.includes(pid)) return '1v1';
  if (sim.arenaQueue2v2.some((u) => u.pids.includes(pid))) return '2v2';
  if (sim.arenaQueueFiesta.some((u) => u.pids.includes(pid))) return 'fiesta';
  return null;
}

export function arenaQueuePosition(sim: Sim, pid: number, format: ArenaFormat): number {
  if (format === '1v1') return sim.arenaQueue1v1.indexOf(pid) + 1;
  const queue = format === 'fiesta' ? sim.arenaQueueFiesta : sim.arenaQueue2v2;
  let pos = 0;
  for (const unit of queue) {
    if (unit.pids.includes(pid)) return pos + 1;
    pos += unit.pids.length;
  }
  return pos + 1;
}

export function arenaDequeue(sim: Sim, pid: number): boolean {
  const i1 = sim.arenaQueue1v1.indexOf(pid);
  if (i1 >= 0) { sim.arenaQueue1v1.splice(i1, 1); return true; }
  const ui = sim.arenaQueue2v2.findIndex((u) => u.pids.includes(pid));
  if (ui >= 0) { sim.arenaQueue2v2.splice(ui, 1); return true; }
  const fi = sim.arenaQueueFiesta.findIndex((u) => u.pids.includes(pid));
  if (fi >= 0) { sim.arenaQueueFiesta.splice(fi, 1); return true; }
  return false;
}

export function freeArenaSlot(sim: Sim): number | null {
  for (let i = 0; i < ARENA_SLOT_COUNT; i++) {
    if (!sim.arenaBusySlots.has(i)) return i;
  }
  return null;
}

export function arenaTeamOf(sim: Sim, match: ArenaMatch, pid: number): 'A' | 'B' | null {
  if (match.teamA.includes(pid)) return 'A';
  if (match.teamB.includes(pid)) return 'B';
  return null;
}

export function arenaAllPids(match: ArenaMatch): number[] {
  return [...match.teamA, ...match.teamB];
}

export function arenaStanding(sim: Sim, meta: PlayerMeta, format: ArenaFormat): ArenaStanding {
  return format === '2v2'
    ? { rating: meta.arena2v2Rating, wins: meta.arena2v2Wins, losses: meta.arena2v2Losses }
    : { rating: meta.arenaRating, wins: meta.arenaWins, losses: meta.arenaLosses };
}

export function arenaRatingForPid(sim: Sim, pid: number, format: ArenaFormat): number {
  const meta = sim.players.get(pid);
  return meta ? arenaStanding(sim, meta, format).rating : ARENA_BASE_RATING;
}

export function addArenaResult(sim: Sim, meta: PlayerMeta, format: ArenaFormat, delta: number, won: boolean | null): { before: number; after: number } {
  const before = arenaStanding(sim, meta, format).rating;
  const after = Math.max(ARENA_MIN_RATING, before + delta);
  if (format === '2v2') {
    meta.arena2v2Rating = after;
    if (won === true) meta.arena2v2Wins++;
    else if (won === false) meta.arena2v2Losses++;
  } else {
    meta.arenaRating = after;
    if (won === true) meta.arenaWins++;
    else if (won === false) meta.arenaLosses++;
  }
  return { before, after };
}

export function arenaTeamRating(sim: Sim, pids: number[], format: ArenaFormat): number {
  if (pids.length === 0) return ARENA_BASE_RATING;
  let sum = 0;
  for (const pid of pids) sum += arenaRatingForPid(sim, pid, format);
  return sum / pids.length;
}

export function isArenaCrossTeam(sim: Sim, match: ArenaMatch, attackerPid: number, targetPid: number): boolean {
  const atkTeam = arenaTeamOf(sim, match, attackerPid);
  const tgtTeam = arenaTeamOf(sim, match, targetPid);
  if (!atkTeam || !tgtTeam || atkTeam === tgtTeam) return false;
  if (arenaIsDown(sim, match, attackerPid)) return false;
  return !arenaIsDown(sim, match, targetPid);
}

export function arenaIsDown(sim: Sim, match: ArenaMatch, pid: number): boolean {
  if (match.fiesta) return match.fiesta.respawn.has(pid);
  return match.defeated.has(pid);
}

export function isArenaTeamWiped(sim: Sim, match: ArenaMatch, team: 'A' | 'B'): boolean {
  const pids = team === 'A' ? match.teamA : match.teamB;
  return pids.every((pid) => match.defeated.has(pid));
}

export function arenaTeamHpFrac(sim: Sim, match: ArenaMatch, team: 'A' | 'B'): number {
  const pids = team === 'A' ? match.teamA : match.teamB;
  let sum = 0, count = 0;
  for (const pid of pids) {
    if (match.defeated.has(pid)) continue;
    const e = sim.entities.get(pid);
    if (!e) continue;
    sum += e.hp / Math.max(1, e.maxHp);
    count++;
  }
  return count > 0 ? sum / count : 0;
}

export function arenaCombatants(sim: Sim, pids: number[]): ArenaCombatant[] {
  const out: ArenaCombatant[] = [];
  for (const pid of pids) {
    const meta = sim.players.get(pid);
    const e = sim.entities.get(pid);
    if (meta && e) out.push({ pid, name: meta.name, cls: meta.cls, level: e.level });
  }
  return out;
}

export function updateArena(sim: Sim): void {
  matchmakeArena1v1(sim);
  matchmakeArena2v2(sim);
  const seen = new Set<ArenaMatch>();
  for (const match of sim.arenaMatches.values()) {
    if (seen.has(match)) continue;
    seen.add(match);
    const missingA = match.teamA.some((pid) => !sim.entities.get(pid));
    const missingB = match.teamB.some((pid) => !sim.entities.get(pid));
    if (missingA || missingB) {
      if (match.state === 'over') returnFromArena(sim, match);
      else {
        let winner: 'A' | 'B' | null = null;
        if (missingA && !missingB) winner = 'B';
        else if (missingB && !missingA) winner = 'A';
        endArenaMatch(sim, match, winner, 'forfeit');
      }
      continue;
    }
    if (match.state === 'over') {
      match.timer -= DT;
      if (match.timer <= 0) returnFromArena(sim, match);
      continue;
    }
    const fighters = arenaAllPids(match).map((pid) => sim.entities.get(pid)!).filter(Boolean);
    if (match.state === 'countdown') {
      const before = Math.ceil(match.timer);
      match.timer -= DT;
      const after = Math.ceil(match.timer);
      if (after < before && after > 0) {
        for (const mPid of arenaAllPids(match)) sim.emit({ type: 'arenaCountdown', seconds: after, pid: mPid });
      }
      if (match.timer <= 0) {
        match.state = 'active';
        match.timer = 0;
        for (const e of fighters) readyArenaFighter(sim, e, { clearPrep: false });
        for (const mPid of arenaAllPids(match)) {
          sim.emit({ type: 'log', text: match.fiesta ? 'FIESTA - GO!' : 'Fight!', color: '#ff5a3c', pid: mPid });
          sim.emit({ type: 'arenaStart', pid: mPid });
        }
        if (match.fiesta) {
          for (const mPid of arenaAllPids(match)) {
            sim.emit({ type: 'fiestaScore', a: 0, b: 0, limit: match.fiesta.scoreLimit, team: arenaTeamOf(sim, match, mPid)!, pid: mPid });
          }
        }
      }
      continue;
    }
    match.timer += DT;
    if (match.fiesta) { updateFiestaActive(sim, match); continue; }
    if (match.timer >= ARENA_MAX_DURATION) {
      const fa = arenaTeamHpFrac(sim, match, 'A');
      const fb = arenaTeamHpFrac(sim, match, 'B');
      const winner = Math.abs(fa - fb) < 0.02 ? null : fa > fb ? 'A' : 'B';
      endArenaMatch(sim, match, winner, 'timeout');
    }
  }
}

export function matchmakeArena1v1(sim: Sim): void {
  let guard = ARENA_SLOT_COUNT + 1;
  while (guard-- > 0) {
    sim.arenaQueue1v1 = sim.arenaQueue1v1.filter((id) => {
      const e = sim.entities.get(id);
      return !!e && !e.dead && !sim.arenaMatches.has(id);
    });
    if (sim.arenaQueue1v1.length < 2 || freeArenaSlot(sim) === null) return;
    const aPid = sim.arenaQueue1v1[0];
    const aRating = arenaRatingForPid(sim, aPid, '1v1');
    let bPid = -1, bestGap = Infinity;
    for (let i = 1; i < sim.arenaQueue1v1.length; i++) {
      const id = sim.arenaQueue1v1[i];
      const gap = Math.abs(arenaRatingForPid(sim, id, '1v1') - aRating);
      if (gap < bestGap) { bestGap = gap; bPid = id; }
    }
    if (bPid < 0) return;
    arenaDequeue(sim, aPid);
    arenaDequeue(sim, bPid);
    startArenaMatch(sim, '1v1', [aPid], [bPid]);
  }
}

export function pruneTeamQueue(sim: Sim, fmt: '2v2' | 'fiesta'): void {
  const keep = (unit: ArenaQueueUnit) => unit.pids.every((id) => {
    const e = sim.entities.get(id);
    return !!e && !e.dead && !sim.arenaMatches.has(id);
  });
  if (fmt === 'fiesta') sim.arenaQueueFiesta = sim.arenaQueueFiesta.filter(keep);
  else sim.arenaQueue2v2 = sim.arenaQueue2v2.filter(keep);
}

export function removeTeamQueueUnits(sim: Sim, units: ArenaQueueUnit[], fmt: '2v2' | 'fiesta'): void {
  const queue = fmt === 'fiesta' ? sim.arenaQueueFiesta : sim.arenaQueue2v2;
  for (const unit of units) {
    const i = queue.indexOf(unit);
    if (i >= 0) queue.splice(i, 1);
  }
}

export function matchmakeArena2v2(sim: Sim): void {
  matchmakeTeamFormat(sim, '2v2');
  matchmakeTeamFormat(sim, 'fiesta');
}

export function matchmakeTeamFormat(sim: Sim, fmt: '2v2' | 'fiesta'): void {
  let guard = ARENA_SLOT_COUNT + 1;
  while (guard-- > 0) {
    pruneTeamQueue(sim, fmt);
    if (freeArenaSlot(sim) === null) return;
    const queue = fmt === 'fiesta' ? sim.arenaQueueFiesta : sim.arenaQueue2v2;

    const premades = queue.filter((u) => u.pids.length === 2);
    if (premades.length >= 2) {
      const anchor = premades[0];
      let best = premades[1], bestGap = Math.abs(premades[1].rating - anchor.rating);
      for (let i = 2; i < premades.length; i++) {
        const gap = Math.abs(premades[i].rating - anchor.rating);
        if (gap < bestGap) { bestGap = gap; best = premades[i]; }
      }
      removeTeamQueueUnits(sim, [anchor, best], fmt);
      startArenaMatch(sim, fmt, anchor.pids, best.pids);
      continue;
    }

    if (premades.length >= 1) {
      const solos = queue.filter((u) => u.pids.length === 1);
      if (solos.length >= 2) {
        const premade = premades[0];
        const anchorSolo = solos[0];
        let partner = solos[1], bestGap = Math.abs(solos[1].rating - anchorSolo.rating);
        for (let i = 2; i < solos.length; i++) {
          const gap = Math.abs(solos[i].rating - anchorSolo.rating);
          if (gap < bestGap) { bestGap = gap; partner = solos[i]; }
        }
        removeTeamQueueUnits(sim, [premade, anchorSolo, partner], fmt);
        startArenaMatch(sim, fmt, premade.pids, [anchorSolo.pids[0], partner.pids[0]]);
        continue;
      }
    }

    const solos = queue.filter((u) => u.pids.length === 1);
    if (solos.length >= 4) {
      const anchor = solos[0];
      let partner = solos[1], bestGap = Math.abs(solos[1].rating - anchor.rating);
      for (let i = 2; i < solos.length; i++) {
        const gap = Math.abs(solos[i].rating - anchor.rating);
        if (gap < bestGap) { bestGap = gap; partner = solos[i]; }
      }
      const teamASet = new Set([anchor.pids[0], partner.pids[0]]);
      const rest = solos.filter((u) => !teamASet.has(u.pids[0]));
      if (rest.length >= 2) {
        removeTeamQueueUnits(sim, [anchor, partner, rest[0], rest[1]], fmt);
        startArenaMatch(sim, fmt, [anchor.pids[0], partner.pids[0]], [rest[0].pids[0], rest[1].pids[0]]);
        continue;
      }
    }
    return;
  }
}

export function startArenaMatch(sim: Sim, format: ArenaFormat, teamA: number[], teamB: number[]): void {
  const slot = freeArenaSlot(sim);
  const allPids = [...teamA, ...teamB];
  const entities = allPids.map((pid) => sim.entities.get(pid));
  const metas = allPids.map((pid) => sim.players.get(pid));
  if (slot === null || entities.some((e) => !e) || metas.some((m) => !m)) {
    if (format === '1v1') {
      for (const pid of allPids) {
        if (sim.entities.get(pid) && !sim.arenaMatches.has(pid)) sim.arenaQueue1v1.unshift(pid);
      }
    } else {
      const requeue = format === 'fiesta' ? sim.arenaQueueFiesta : sim.arenaQueue2v2;
      const okA = teamA.every((pid) => sim.entities.get(pid) && !sim.arenaMatches.has(pid));
      const okB = teamB.every((pid) => sim.entities.get(pid) && !sim.arenaMatches.has(pid));
      if (okB) requeue.unshift({ pids: teamB, rating: arenaTeamRating(sim, teamB, format) });
      if (okA) requeue.unshift({ pids: teamA, rating: arenaTeamRating(sim, teamA, format) });
    }
    return;
  }
  sim.arenaBusySlots.add(slot);
  const returns = new Map<number, { x: number; z: number; facing: number }>();
  for (let i = 0; i < allPids.length; i++) {
    const e = entities[i]!;
    returns.set(allPids[i], { x: e.pos.x, z: e.pos.z, facing: e.facing });
  }
  const isFiesta = format === 'fiesta';
  const countdown = isFiesta ? FIESTA_COUNTDOWN : ARENA_COUNTDOWN;
  const match: ArenaMatch = {
    id: sim.nextArenaMatchId++, format, teamA, teamB, slot, state: 'countdown', timer: countdown,
    returns, ratingA: arenaTeamRating(sim, teamA, format), ratingB: arenaTeamRating(sim, teamB, format),
    defeated: new Set(),
    fiesta: isFiesta ? createFiestaState(sim) : undefined,
  };
  for (const pid of allPids) sim.arenaMatches.set(pid, match);
  const origin = arenaOrigin(slot);
  if (format === '1v1') {
    placeInArena(sim, entities[0]!, origin, ARENA_SPAWN_A);
    placeInArena(sim, entities[1]!, origin, ARENA_SPAWN_B);
  } else {
    placeTeamInArena(sim, teamA, origin, ARENA_SPAWNS_A_2v2);
    placeTeamInArena(sim, teamB, origin, ARENA_SPAWNS_B_2v2);
  }
  // Fiesta: everyone fights at a balanced level 20 - standardize before the
  // clean-slate reset so countdown stats/abilities already reflect it.
  if (isFiesta) {
    for (let i = 0; i < allPids.length; i++) {
      const m = metas[i]; const e = entities[i];
      if (m && e) fiestaStandardize(sim, m, e);
    }
  }
  for (const e of entities) resetForArena(sim, e!);
  emitArenaFound(sim, match);
  const stepText = isFiesta
    ? 'Welcome to the 2v2 FIESTA! Score takedowns, grab augments, survive the ring!'
    : 'You step onto the sands of the Ashen Coliseum.';
  for (const mPid of allPids) {
    sim.emit({ type: 'arenaCountdown', seconds: countdown, pid: mPid });
    sim.emit({ type: 'log', text: stepText, color: isFiesta ? '#ff3df0' : '#ffa040', pid: mPid });
  }
}

export function createFiestaState(sim: Sim): FiestaState {
  return {
    scoreA: 0, scoreB: 0, scoreLimit: FIESTA_SCORE_LIMIT,
    wave: 0, nextWaveAt: FIESTA_FIRST_WAVE_AT,
    offers: new Map(), ringRadius: FIESTA_RING_START, ringTarget: FIESTA_RING_START,
    respawn: new Map(), deaths: new Map(), kills: new Map(), streak: new Map(), lastKill: new Map(),
    pending: new Map(), powerups: [], nextPowerupId: 1, powerupTimer: FIESTA_POWERUP_FIRST,
    firstBlood: false,
    // Per-match deterministic stream, seeded off the sim clock + slot so a
    // replay re-offers identical augment cards.
    rng: new Rng((sim.tickCount * 2654435761 + sim.nextArenaMatchId * 40503) >>> 0),
  };
}

export function emitArenaFound(sim: Sim, match: ArenaMatch): void {
  for (const pid of arenaAllPids(match)) {
    const myTeam = arenaTeamOf(sim, match, pid)!;
    const allyPids = (myTeam === 'A' ? match.teamA : match.teamB).filter((p) => p !== pid);
    const enemyPids = myTeam === 'A' ? match.teamB : match.teamA;
    const allies = arenaCombatants(sim, allyPids);
    const enemies = arenaCombatants(sim, enemyPids);
    const primary = enemies[0];
    if (!primary) continue;
    sim.emit({
      type: 'arenaFound', format: match.format,
      oppName: enemies.map((e) => e.name).join(' & '),
      oppClass: primary.cls, oppLevel: primary.level,
      allies, enemies, pid,
    });
  }
}

export function placeInArena(sim: Sim, e: Entity, origin: { x: number; z: number }, spawn: { x: number; z: number; facing: number }): void {
  e.pos = sim.groundPos(origin.x + spawn.x, origin.z + spawn.z);
  e.prevPos = { ...e.pos };
  e.facing = spawn.facing;
  e.prevFacing = spawn.facing;
  sim.rebucket(e);
}

export function placeTeamInArena(sim: Sim, pids: number[], origin: { x: number; z: number }, spawns: { x: number; z: number; facing: number }[]): void {
  for (let i = 0; i < pids.length; i++) {
    const e = sim.entities.get(pids[i]);
    if (e) placeInArena(sim, e, origin, spawns[i] ?? spawns[spawns.length - 1]);
  }
}

export function resetForArena(sim: Sim, e: Entity): void {
  readyArenaFighter(sim, e, { clearPrep: true });
}

export function readyArenaFighter(sim: Sim, e: Entity, opts: { clearPrep: boolean }): void {
  e.dead = false;
  if (opts.clearPrep) {
    e.auras = [];
    e.cooldowns.clear();
    e.ccDr.clear();
  }
  const meta = sim.players.get(e.id);
  if (meta) recalcPlayerStats(e, meta.cls, meta.equipment, sim.playerMods(meta));
  e.hp = e.maxHp;
  e.resource = e.resourceType === 'mana' ? e.maxResource : e.resourceType === 'energy' ? 100 : 0;
  e.targetId = null;
  e.autoAttack = false;
  e.queuedOnSwing = null;
  e.castingAbility = null;
  e.castRemaining = 0;
  e.channeling = false;
  e.comboPoints = 0;
  e.comboTargetId = null;
  e.gcdRemaining = 0;
  e.swingTimer = 0;
  e.chargeTargetId = null;
  e.chargePath = [];
  e.followTargetId = null;
  e.combatTimer = 99;
  e.inCombat = false;
  e.sitting = false;
  e.eating = null;
  e.drinking = null;
}

export function endArenaMatch(sim: Sim, match: ArenaMatch, winnerTeam: 'A' | 'B' | null, reason: 'defeat' | 'timeout' | 'forfeit'): void {
  const ratingA0 = match.ratingA;
  const ratingB0 = match.ratingB;
  // Fiesta is unranked party play - it never moves the Elo ladder.
  const ranked = !match.fiesta;
  let deltaA: number;
  if (!ranked) {
    deltaA = 0;
  } else if (winnerTeam === null) {
    deltaA = eloDelta(ratingA0, ratingB0, 0.5);
  } else if (winnerTeam === 'A') {
    deltaA = eloDelta(ratingA0, ratingB0, 1);
  } else {
    deltaA = -eloDelta(ratingB0, ratingA0, 1);
  }

  const scoreTeam = (team: 'A' | 'B', delta: number, won: boolean | null) => {
    const pids = team === 'A' ? match.teamA : match.teamB;
    const enemies = team === 'A' ? match.teamB : match.teamA;
    const enemyNames = enemies.map((pid) => sim.players.get(pid)?.name ?? '?').join(' & ');
    for (const pid of pids) {
      const meta = sim.players.get(pid);
      if (!meta) continue;
      // Fiesta is unranked party play - it never moves the ladder, so report
      // an unchanged rating; ranked bouts go through the per-bracket updater.
      let ratingBefore: number, ratingAfter: number;
      if (ranked) {
        ({ before: ratingBefore, after: ratingAfter } = addArenaResult(sim, meta, match.format, delta, won));
      } else {
        ratingBefore = ratingAfter = arenaStanding(sim, meta, match.format).rating;
      }
      sim.emit({
        type: 'arenaEnd', pid, format: match.format,
        draw: winnerTeam === null, won: won === true,
        oppName: enemyNames, ratingBefore, ratingAfter,
        allies: arenaCombatants(sim, pids.filter((p) => p !== pid)),
        enemies: arenaCombatants(sim, enemies),
      });
    }
  };

  const wonA = winnerTeam === null ? null : winnerTeam === 'A';
  const wonB = winnerTeam === null ? null : winnerTeam === 'B';
  scoreTeam('A', deltaA, wonA);
  scoreTeam('B', -deltaA, wonB);

  if (reason === 'forfeit') { returnFromArena(sim, match); return; }

  const allPresent = arenaAllPids(match).every((pid) => sim.entities.get(pid));
  if (!allPresent) { returnFromArena(sim, match); return; }

  for (const pid of arenaAllPids(match)) {
    if (match.defeated.has(pid)) continue;
    const e = sim.entities.get(pid);
    if (e) resetForArena(sim, e);
  }
  match.state = 'over';
  match.timer = ARENA_RETURN_DELAY;
  const overText = match.fiesta ? 'FIESTA OVER! What a party. Returning to the world…' : 'The bout is decided. Returning to the world…';
  for (const mPid of arenaAllPids(match)) {
    sim.emit({ type: 'log', text: overText, color: match.fiesta ? '#ff3df0' : '#ffa040', pid: mPid });
  }
}

export function returnFromArena(sim: Sim, match: ArenaMatch): void {
  for (const pid of arenaAllPids(match)) sim.arenaMatches.delete(pid);
  sim.arenaBusySlots.delete(match.slot);
  for (const pid of arenaAllPids(match)) {
    const e = sim.entities.get(pid);
    const ret = match.returns.get(pid);
    if (!e || !ret) continue;
    // Fiesta augments + the level-20 standardization are bout-only - undo both
    // before the player goes home so resetForArena recomputes their real stats.
    if (match.fiesta) {
      const meta = sim.players.get(pid);
      if (meta) { fiestaRestoreChar(sim, meta, e); clearFiestaAugments(sim, meta, e); }
    }
    resetForArena(sim, e);
    e.pos = sim.groundPos(ret.x, ret.z);
    e.prevPos = { ...e.pos };
    e.facing = ret.facing;
    e.dead = false;
    sim.rebucket(e);
    sim.emit({ type: 'respawn', pid: e.id });
  }
}

export function arenaMatchFor(sim: Sim, pid: number): ArenaMatch | null {
  return sim.arenaMatches.get(pid) ?? null;
}

export function mergeAugmentMods(base: TalentModifiers, augIds: string[]): TalentModifiers {
  const m: TalentModifiers = {
    spec: base.spec, role: base.role,
    stats: { ...base.stats },
    global: { ...base.global },
    abilities: {},
    grants: [...base.grants],
  };
  for (const k in base.abilities) m.abilities[k] = { ...base.abilities[k] };
  for (const id of augIds) {
    const eff = AUGMENTS_BY_ID[id]?.effect;
    if (!eff) continue;
    if (eff.stats) {
      const s = m.stats, e = eff.stats;
      s.str += e.str ?? 0; s.agi += e.agi ?? 0; s.sta += e.sta ?? 0; s.int += e.int ?? 0; s.spi += e.spi ?? 0;
      s.armor += e.armor ?? 0; s.ap += e.ap ?? 0; s.crit += e.crit ?? 0; s.dodge += e.dodge ?? 0;
      s.apPct += e.apPct ?? 0; s.staPct += e.staPct ?? 0; s.armorPct += e.armorPct ?? 0; s.maxHpPct += e.maxHpPct ?? 0;
    }
    if (eff.global) {
      const g = m.global, e = eff.global;
      g.meleeDmgPct += e.meleeDmgPct ?? 0; g.spellDmgPct += e.spellDmgPct ?? 0;
      g.healPct += e.healPct ?? 0; g.threatPct += e.threatPct ?? 0;
    }
    for (const am of eff.ability ?? []) {
      const cur = m.abilities[am.ability] ?? (m.abilities[am.ability] = { dmgPct: 0, flatDmg: 0, costPct: 0, cooldownPct: 0, castPct: 0 });
      cur.dmgPct += am.dmgPct ?? 0; cur.flatDmg += am.flatDmg ?? 0;
      cur.costPct += am.costPct ?? 0; cur.cooldownPct += am.cooldownPct ?? 0; cur.castPct += am.castPct ?? 0;
    }
    if (eff.grant) m.grants.push({ ability: eff.grant.ability, rank: eff.grant.rank ?? 1 });
  }
  return m;
}

export function fiestaApplyAugments(sim: Sim, meta: PlayerMeta, e: Entity): void {
  meta.fiestaMods = mergeAugmentMods(meta.talentMods, meta.fiestaAugments);
  const sp: AugmentSpecial = {};
  for (const id of meta.fiestaAugments) {
    const s = AUGMENTS_BY_ID[id]?.special;
    if (!s) continue;
    if (s.lifestealPct) sp.lifestealPct = (sp.lifestealPct ?? 0) + s.lifestealPct;
    if (s.moveSpeedPct) sp.moveSpeedPct = (sp.moveSpeedPct ?? 0) + s.moveSpeedPct;
    if (s.scorePerKill) sp.scorePerKill = (sp.scorePerKill ?? 0) + s.scorePerKill;
  }
  meta.fiestaSpecial = sp;
  meta.known = abilitiesKnownAt(meta.cls, e.level, meta.fiestaMods);
  const frac = e.maxHp > 0 ? e.hp / e.maxHp : 1;
  recalcPlayerStats(e, meta.cls, meta.equipment, meta.fiestaMods);
  e.hp = e.dead ? 0 : Math.max(1, Math.round(e.maxHp * frac));
}

export function clearFiestaAugments(sim: Sim, meta: PlayerMeta, e: Entity): void {
  if (meta.fiestaAugments.length === 0 && !meta.fiestaMods && !meta.fiestaSpecial.lifestealPct
    && !meta.fiestaSpecial.moveSpeedPct && !meta.fiestaSpecial.scorePerKill) return;
  meta.fiestaAugments = [];
  meta.fiestaMods = null;
  meta.fiestaSpecial = {};
  meta.known = abilitiesKnownAt(meta.cls, e.level, meta.talentMods);
  recalcPlayerStats(e, meta.cls, meta.equipment, meta.talentMods);
}

export function fiestaStandardize(sim: Sim, meta: PlayerMeta, e: Entity): void {
  if (meta.fiestaRestore) return;
  meta.fiestaRestore = { level: e.level, xp: meta.xp, talents: cloneAllocation(meta.talents) };
  e.level = FIESTA_STANDARD_LEVEL;
  meta.talents = defaultBuild(meta.cls, talentPointsAtLevel(FIESTA_STANDARD_LEVEL));
  meta.talentMods = computeTalentModifiers(meta.cls, meta.talents);
  meta.known = abilitiesKnownAt(meta.cls, e.level, sim.playerMods(meta));
  recalcPlayerStats(e, meta.cls, meta.equipment, sim.playerMods(meta));
}

export function fiestaRestoreChar(sim: Sim, meta: PlayerMeta, e: Entity): void {
  const snap = meta.fiestaRestore;
  if (!snap) return;
  e.level = snap.level;
  meta.xp = snap.xp;
  meta.talents = snap.talents;
  meta.talentMods = computeTalentModifiers(meta.cls, meta.talents);
  meta.fiestaRestore = null;
  meta.known = abilitiesKnownAt(meta.cls, e.level, meta.talentMods);
  recalcPlayerStats(e, meta.cls, meta.equipment, meta.talentMods);
}

export function arenaAugmentPick(sim: Sim, augmentId: string, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const id = r.meta.entityId;
  const match = sim.arenaMatches.get(id);
  if (!match?.fiesta || match.state !== 'active') return;
  const offer = match.fiesta.offers.get(id);
  if (!offer) { sim.error(id, 'You have no augment to choose right now.'); return; }
  if (!offer.choices.includes(augmentId)) { sim.error(id, 'That augment is not on offer.'); return; }
  match.fiesta.offers.delete(id);
  r.meta.fiestaAugments.push(augmentId);
  fiestaApplyAugments(sim, r.meta, r.e);
  for (const mPid of arenaAllPids(match)) {
    sim.emit({ type: 'augmentChosen', augmentId, byPid: id, byName: r.meta.name, mine: mPid === id, pid: mPid });
  }
  // Still benched with more waves banked? Offer the next one right away.
  if (arenaIsDown(sim, match, id)) fiestaPresentPending(sim, match, id);
}

export function fiestaRespawnTime(deaths: number, elapsed: number): number {
  const t = FIESTA_RESPAWN_BASE
    + (deaths - 1) * FIESTA_RESPAWN_PER_DEATH
    + Math.floor(elapsed / 60) * FIESTA_RESPAWN_PER_MINUTE;
  return Math.min(FIESTA_RESPAWN_MAX, t);
}

export function fiestaDownEntity(sim: Sim, e: Entity, killer: Entity | null): void {
  e.dead = true;
  e.hp = 0;
  e.auras = [];
  e.ccDr.clear();
  e.castingAbility = null;
  e.castRemaining = 0;
  e.channeling = false;
  e.autoAttack = false;
  e.queuedOnSwing = null;
  e.comboPoints = 0;
  e.comboTargetId = null;
  e.eating = null; e.drinking = null; e.sitting = false;
  e.chargeTargetId = null; e.chargePath = []; e.followTargetId = null;
  e.targetId = null;
  const meta = sim.players.get(e.id);
  if (meta) meta.counters.deaths++;
  sim.emit({ type: 'death', entityId: e.id, killerId: killer?.id ?? -1 });
}

export function fiestaDown(sim: Sim, match: ArenaMatch, victim: Entity, killerPid: number | null): void {
  const f = match.fiesta!;
  if (f.respawn.has(victim.id)) return;
  const killer = killerPid !== null ? sim.entities.get(killerPid) ?? null : null;
  fiestaDownEntity(sim, victim, killer);
  const deaths = (f.deaths.get(victim.id) ?? 0) + 1;
  f.deaths.set(victim.id, deaths);
  const respawnIn = fiestaRespawnTime(deaths, match.timer);
  f.respawn.set(victim.id, respawnIn);
  f.streak.set(victim.id, 0);
  sim.emit({ type: 'fiestaDown', seconds: Math.ceil(respawnIn), pid: victim.id });
  // Down time is the polite moment to offer any augment that's been waiting.
  fiestaPresentPending(sim, match, victim.id);
}

export function fiestaTakedown(sim: Sim, match: ArenaMatch, killerPid: number, victim: Entity): void {
  const f = match.fiesta!;
  const victimStreak = f.streak.get(victim.id) ?? 0;
  const killerTeam = arenaTeamOf(sim, match, killerPid);
  const killerMeta = sim.players.get(killerPid);
  const points = 1 + (killerMeta?.fiestaSpecial.scorePerKill ?? 0);
  if (killerTeam === 'A') f.scoreA += points; else if (killerTeam === 'B') f.scoreB += points;
  if (killerMeta) killerMeta.counters.kills++;
  f.kills.set(killerPid, (f.kills.get(killerPid) ?? 0) + 1);

  fiestaDown(sim, match, victim, killerPid);

  const now = match.timer;
  const rapid = now - (f.lastKill.get(killerPid) ?? -999) <= 4;
  f.lastKill.set(killerPid, now);
  const ks = (f.streak.get(killerPid) ?? 0) + 1;
  f.streak.set(killerPid, ks);
  if (!f.firstBlood) { f.firstBlood = true; sim.emit({ type: 'fiestaWord', flavor: 'firstblood', pid: killerPid }); }
  else if (victimStreak >= 3) sim.emit({ type: 'fiestaWord', flavor: 'shutdown', pid: killerPid });
  else if (rapid) sim.emit({ type: 'fiestaWord', flavor: 'doublekill', pid: killerPid });
  else if (ks >= 3) sim.emit({ type: 'fiestaWord', flavor: 'spree', n: ks, pid: killerPid });
  else sim.emit({ type: 'fiestaWord', flavor: 'kill', pid: killerPid });

  for (const mPid of arenaAllPids(match)) {
    sim.emit({ type: 'fiestaScore', a: f.scoreA, b: f.scoreB, limit: f.scoreLimit, team: arenaTeamOf(sim, match, mPid)!, pid: mPid });
  }

  if (f.scoreA >= f.scoreLimit || f.scoreB >= f.scoreLimit) {
    endArenaMatch(sim, match, f.scoreA >= f.scoreLimit ? 'A' : 'B', 'defeat');
  }
}

export function fiestaRevive(sim: Sim, match: ArenaMatch, e: Entity): void {
  const f = match.fiesta!;
  f.respawn.delete(e.id);
  const team = arenaTeamOf(sim, match, e.id);
  if (!team) return;
  const origin = arenaOrigin(match.slot);
  const spawns = team === 'A' ? ARENA_SPAWNS_A_2v2 : ARENA_SPAWNS_B_2v2;
  const teamPids = team === 'A' ? match.teamA : match.teamB;
  const idx = Math.max(0, teamPids.indexOf(e.id));
  placeInArena(sim, e, origin, spawns[idx] ?? spawns[0]);
  readyArenaFighter(sim, e, { clearPrep: true });
  sim.emit({ type: 'respawn', pid: e.id });
  sim.emit({ type: 'fiestaWord', flavor: 'revived', pid: e.id });
}

export function fiestaOpenWave(sim: Sim, match: ArenaMatch): void {
  const f = match.fiesta!;
  f.wave++;
  f.nextWaveAt = match.timer + FIESTA_WAVE_INTERVAL;
  // Close the ring one step toward its minimum with each wave.
  const frac = f.wave / FIESTA_TOTAL_WAVES;
  f.ringTarget = Math.round(FIESTA_RING_START - (FIESTA_RING_START - FIESTA_RING_MIN) * frac);
  const tier = tierForWave(f.wave);
  for (const pid of arenaAllPids(match)) {
    const meta = sim.players.get(pid);
    const e = sim.entities.get(pid);
    if (!meta || !e) continue;
    const owned = new Set(meta.fiestaAugments);
    const pool = eligibleAugments(tier, meta.cls, sim.playerMods(meta).role, owned);
    const choices = fiestaPickOffers(f.rng, pool, 3);
    if (choices.length === 0) continue;
    // Don't interrupt the fight: queue the offer and reveal it on the player's
    // next death (or right now if they're already down).
    const queue = f.pending.get(pid) ?? [];
    queue.push({ tier, wave: f.wave, choices });
    f.pending.set(pid, queue);
    if (arenaIsDown(sim, match, pid)) fiestaPresentPending(sim, match, pid);
  }
  for (const mPid of arenaAllPids(match)) {
    sim.emit({ type: 'fiestaWave', wave: f.wave, totalWaves: FIESTA_TOTAL_WAVES, pid: mPid });
  }
}

export function fiestaPresentPending(sim: Sim, match: ArenaMatch, pid: number): void {
  const f = match.fiesta!;
  if (f.offers.has(pid)) return;
  const queue = f.pending.get(pid);
  if (!queue || queue.length === 0) return;
  const next = queue.shift()!;
  if (queue.length === 0) f.pending.delete(pid);
  f.offers.set(pid, next);
  sim.emit({ type: 'augmentOffer', tier: next.tier, wave: next.wave, choices: next.choices, pid });
}

export function fiestaPickOffers(rng: Rng, pool: AugmentDef[], n: number): string[] {
  const arr = pool.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
  }
  return arr.slice(0, Math.min(n, arr.length)).map((a) => a.id);
}

export function fiestaRingDamage(sim: Sim, match: ArenaMatch): void {
  if (sim.tickCount % 10 !== 0) return; // twice a second
  const f = match.fiesta!;
  const origin = arenaOrigin(match.slot);
  const cx = origin.x + FIESTA_RING_CX, cz = origin.z + FIESTA_RING_CZ;
  const interval = 10 * DT;
  for (const pid of arenaAllPids(match)) {
    if (arenaIsDown(sim, match, pid)) continue;
    const e = sim.entities.get(pid);
    if (!e || e.dead) continue;
    const d = Math.hypot(e.pos.x - cx, e.pos.z - cz);
    if (d <= f.ringRadius) continue;
    const dmg = Math.max(1, Math.round(e.maxHp * FIESTA_RING_DPS_PCT * interval));
    sim.emit({ type: 'damage', sourceId: -1, targetId: pid, amount: Math.min(dmg, e.hp), crit: false, school: 'fire', ability: null, kind: 'hit' });
    if (e.hp - dmg <= 0) { e.hp = 0; fiestaDown(sim, match, e, null); }
    else e.hp -= dmg;
  }
}

export function updateFiestaActive(sim: Sim, match: ArenaMatch): void {
  const f = match.fiesta!;
  if (match.timer >= FIESTA_MAX_DURATION) {
    const winner = f.scoreA === f.scoreB ? null : f.scoreA > f.scoreB ? 'A' : 'B';
    endArenaMatch(sim, match, winner, 'timeout');
    return;
  }
  // Ease the ring toward its target radius and burn anyone caught outside.
  if (f.ringRadius > f.ringTarget) {
    f.ringRadius = Math.max(f.ringTarget, f.ringRadius - FIESTA_RING_SHRINK_RATE * DT);
  }
  fiestaRingDamage(sim, match);
  fiestaUpdatePowerups(sim, match);
  if (f.wave < FIESTA_TOTAL_WAVES && match.timer >= f.nextWaveAt) fiestaOpenWave(sim, match);
  for (const [pid, t] of [...f.respawn]) {
    const nt = t - DT;
    const e = sim.entities.get(pid);
    if (!e) { f.respawn.delete(pid); continue; }
    if (nt <= 0) fiestaRevive(sim, match, e);
    else f.respawn.set(pid, nt);
  }
}

export function fiestaUpdatePowerups(sim: Sim, match: ArenaMatch): void {
  const f = match.fiesta!;
  // age existing power-ups (telegraph → ready → despawn)
  for (let i = f.powerups.length - 1; i >= 0; i--) {
    const p = f.powerups[i];
    p.timer -= DT;
    if (p.timer <= 0) {
      if (p.state === 'spawning') { p.state = 'ready'; p.timer = FIESTA_POWERUP_TTL; }
      else { f.powerups.splice(i, 1); }
    }
  }
  // pickups: a live fighter touching a ready power-up scoops it
  for (let i = f.powerups.length - 1; i >= 0; i--) {
    const p = f.powerups[i];
    if (p.state !== 'ready') continue;
    for (const pid of arenaAllPids(match)) {
      if (arenaIsDown(sim, match, pid)) continue;
      const e = sim.entities.get(pid);
      if (!e || e.dead) continue;
      if (Math.hypot(e.pos.x - p.x, e.pos.z - p.z) > FIESTA_POWERUP_RADIUS) continue;
      fiestaGrabPowerup(sim, e, p);
      f.powerups.splice(i, 1);
      break;
    }
  }
  // spawn timer
  f.powerupTimer -= DT;
  if (f.powerupTimer <= 0) {
    f.powerupTimer = FIESTA_POWERUP_INTERVAL;
    if (f.powerups.length < FIESTA_POWERUP_MAX) fiestaSpawnPowerup(sim, match);
  }
}

export function fiestaSpawnPowerup(sim: Sim, match: ArenaMatch): void {
  const f = match.fiesta!;
  const def: PowerupDef = f.rng.pick(POWERUPS);
  const origin = arenaOrigin(match.slot);
  const cx = origin.x + FIESTA_RING_CX, cz = origin.z + FIESTA_RING_CZ;
  // somewhere inside the current ring (kept off the exact centre)
  const ang = f.rng.next() * Math.PI * 2;
  const r = (0.25 + f.rng.next() * 0.6) * Math.max(3, f.ringRadius - 2);
  f.powerups.push({
    id: f.nextPowerupId++, defId: def.id,
    x: cx + Math.sin(ang) * r, z: cz + Math.cos(ang) * r,
    state: 'spawning', timer: FIESTA_POWERUP_TELEGRAPH,
  });
}

export function fiestaGrabPowerup(sim: Sim, e: Entity, p: FiestaPowerup): void {
  const def = POWERUPS_BY_ID[p.defId];
  if (!def) return;
  // Re-apply (refreshing) each buff aura for the power-up's duration. These are
  // real auras, so they survive recalc and tick down in updateAuras.
  for (const b of def.buffs) {
    sim.applyAura(e, {
      id: `powerup_${def.id}_${b.kind}`, name: def.name, kind: b.kind,
      remaining: def.duration, duration: def.duration, value: b.value,
      sourceId: e.id, school: 'nature',
    });
  }
  // The client localizes the pickup banner/log from this event (defId), so no
  // English log text is emitted from the sim here.
  sim.emit({ type: 'fiestaPowerup', entityId: e.id, defId: def.id, glow: def.glow, duration: def.duration });
}

export function fiestaPracticeActive(sim: Sim): boolean {
  return sim.fiestaBotPids.some((pid) => sim.entities.has(pid));
}

export function startFiestaPractice(sim: Sim): boolean {
  const me = sim.entities.get(sim.primaryId);
  const meMeta = sim.players.get(sim.primaryId);
  if (!me || !meMeta) return false;
  if (fiestaPracticeActive(sim)) { stopFiestaPractice(sim); return false; }
  if (me.pos.x > DUNGEON_X_THRESHOLD) return false; // must queue from the overworld

  sim.fiestaBotPids = [];
  const kit: { cls: PlayerClass; name: string }[] = [
    { cls: 'paladin', name: 'Sir Botsworth' },
    { cls: 'mage', name: 'Botzo the Arcane' },
    { cls: 'rogue', name: 'Sneakbot' },
  ];
  for (let i = 0; i < kit.length; i++) {
    const pid = sim.addPlayer(kit[i].cls, kit[i].name);
    const e = sim.entities.get(pid);
    if (e) {
      const ang = (i / kit.length) * Math.PI * 2;
      e.pos = sim.groundPos(me.pos.x + Math.sin(ang) * 4, me.pos.z + Math.cos(ang) * 4);
      e.prevPos = { ...e.pos };
      sim.rebucket(e);
      if (me.level > 1) sim.setPlayerLevel(me.level, pid); // a fair fight
    }
    sim.fiestaBotPids.push(pid);
  }
  fiestaPracticeRequeue(sim, true);
  return true;
}

export function stopFiestaPractice(sim: Sim): void {
  for (const pid of sim.fiestaBotPids) {
    arenaQueueLeave(sim, pid);
    const match = sim.arenaMatches.get(pid);
    if (match) returnFromArena(sim, match);
    if (sim.entities.has(pid)) sim.removePlayer(pid);
  }
  sim.fiestaBotPids = [];
}

export function fiestaPracticeRequeue(sim: Sim, includeMe: boolean): void {
  const ids = includeMe ? [sim.primaryId, ...sim.fiestaBotPids] : [...sim.fiestaBotPids];
  for (const pid of ids) {
    const e = sim.entities.get(pid);
    if (!e || e.dead) continue;
    if (sim.arenaMatches.has(pid) || isArenaQueued(sim, pid)) continue;
    if (e.pos.x > DUNGEON_X_THRESHOLD) continue;
    arenaQueueJoin(sim, pid, 'fiesta');
  }
}

export function updateFiestaBots(sim: Sim): void {
  if (sim.fiestaBotPids.length === 0) return;
  // drop any bot that no longer exists (shouldn't happen offline, but be safe)
  sim.fiestaBotPids = sim.fiestaBotPids.filter((pid) => sim.entities.has(pid));
  fiestaPracticeRequeue(sim, false);
  for (const pid of sim.fiestaBotPids) driveFiestaBot(sim, pid);
}

export function driveFiestaBot(sim: Sim, pid: number): void {
  const e = sim.entities.get(pid);
  const meta = sim.players.get(pid);
  if (!e || !meta) return;
  const match = sim.arenaMatches.get(pid);
  // Snap up any offered augment immediately (random, deterministic via rng).
  if (match?.fiesta) {
    const offer = match.fiesta.offers.get(pid);
    if (offer && offer.choices.length) arenaAugmentPick(sim, sim.rng.pick(offer.choices), pid);
  }
  meta.moveInput = emptyMoveInput();
  if (e.dead || !match?.fiesta || match.state !== 'active') return;

  const team = arenaTeamOf(sim, match, pid);
  const enemyPids = team === 'A' ? match.teamB : match.teamA;
  let target: Entity | null = null, best = Infinity;
  for (const id of enemyPids) {
    const en = sim.entities.get(id);
    if (!en || en.dead || arenaIsDown(sim, match, id)) continue;
    const d = dist2d(e.pos, en.pos);
    if (d < best) { best = d; target = en; }
  }

  // Stay inside the closing ring above all else.
  const origin = arenaOrigin(match.slot);
  const cx = origin.x + FIESTA_RING_CX, cz = origin.z + FIESTA_RING_CZ;
  const distCenter = Math.hypot(e.pos.x - cx, e.pos.z - cz);
  if (distCenter > match.fiesta.ringRadius - 2.5) {
    e.facing = angleTo(e.pos, { x: cx, y: 0, z: cz });
    meta.moveInput.forward = true;
    return;
  }
  if (!target) return;

  e.facing = angleTo(e.pos, target.pos);
  const engageRange = CLASSES[meta.cls].ranged ? 22 : MELEE_RANGE * 0.9;
  if (best > engageRange) meta.moveInput.forward = true;
  e.targetId = target.id;
  if (!e.autoAttack) sim.startAutoAttack(pid);
  // Fire an offensive ability now and then (staggered per bot by pid).
  if (sim.tickCount % 24 === pid % 24) {
    const ability = pickBotAbility(meta);
    if (ability) sim.castAbility(ability, pid);
  }
}

export function pickBotAbility(meta: PlayerMeta): string | null {
  for (const k of meta.known) {
    const def = k.def;
    if (def.targetType === 'friendly' || !def.requiresTarget) continue;
    const dealsDamage = def.effects.some((ef) =>
      ef.type === 'directDamage' || ef.type === 'weaponDamage' || ef.type === 'dot');
    if (dealsDamage) return def.id;
  }
  return null;
}

export function fiestaMatchInfo(sim: Sim, match: ArenaMatch, pid: number, team: 'A' | 'B'): import('../world_api').FiestaMatchInfo {
  const f = match.fiesta!;
  const origin = arenaOrigin(match.slot);
  const meta = sim.players.get(pid);
  const offer = f.offers.get(pid);
  const respawn = f.respawn.get(pid) ?? 0;
  const roster = (pids: number[]): import('../world_api').FiestaScoreboardPlayer[] =>
    pids.map((p) => {
      const m = sim.players.get(p);
      const e = sim.entities.get(p);
      return {
        pid: p, name: m?.name ?? '?', cls: m?.cls ?? 'warrior',
        kills: f.kills.get(p) ?? 0, down: f.respawn.has(p), me: p === pid,
      };
    });
  const powerups = f.powerups.map((p) => ({
    id: p.id, defId: p.defId, x: p.x, z: p.z, state: p.state,
    frac: p.state === 'spawning'
      ? 1 - Math.max(0, p.timer) / FIESTA_POWERUP_TELEGRAPH
      : Math.max(0, p.timer) / FIESTA_POWERUP_TTL,
    color: POWERUPS_BY_ID[p.defId]?.color ?? 0xffffff,
  }));
  return {
    team,
    scoreA: f.scoreA, scoreB: f.scoreB,
    myScore: team === 'A' ? f.scoreA : f.scoreB,
    theirScore: team === 'A' ? f.scoreB : f.scoreA,
    scoreLimit: f.scoreLimit,
    wave: f.wave, totalWaves: FIESTA_TOTAL_WAVES,
    ring: { cx: origin.x + FIESTA_RING_CX, cz: origin.z + FIESTA_RING_CZ, radius: f.ringRadius },
    down: f.respawn.has(pid),
    respawnIn: Math.ceil(respawn),
    augments: meta ? [...meta.fiestaAugments] : [],
    offer: offer ? { tier: offer.tier, wave: offer.wave, choices: [...offer.choices] } : null,
    augmentPending: f.pending.get(pid)?.length ?? 0,
    teamA: roster(match.teamA),
    teamB: roster(match.teamB),
    powerups,
  };
}

export function arenaLadder(sim: Sim, format: ArenaFormat = '1v1'): import('../world_api').ArenaLadderEntry[] {
  const rows: import('../world_api').ArenaLadderEntry[] = [];
  for (const meta of sim.players.values()) {
    const e = sim.entities.get(meta.entityId);
    if (!e) continue;
    const standing = arenaStanding(sim, meta, format);
    rows.push({ pid: meta.entityId, name: meta.name, cls: meta.cls, rating: standing.rating, wins: standing.wins, losses: standing.losses });
  }
  rows.sort((x, y) => y.rating - x.rating || y.wins - x.wins);
  return rows.slice(0, ARENA_LADDER_SIZE);
}

export function arenaInfoFor(sim: Sim, pid: number): import('../world_api').ArenaInfo | null {
  const meta = sim.players.get(pid);
  if (!meta) return null;
  const match = sim.arenaMatches.get(pid);
  const queuedFmt = arenaQueuedFormat(sim, pid);
  let matchInfo: import('../world_api').ArenaInfo['match'] = null;
  if (match) {
    const myTeam = arenaTeamOf(sim, match, pid);
    if (myTeam) {
      const allyPids = (myTeam === 'A' ? match.teamA : match.teamB).filter((p) => p !== pid);
      const enemyPids = myTeam === 'A' ? match.teamB : match.teamA;
      const allies = arenaCombatants(sim, allyPids);
      const enemies = arenaCombatants(sim, enemyPids);
      const primary = enemies[0];
      if (primary) {
        matchInfo = {
          format: match.format, state: match.state,
          oppName: enemies.map((e) => e.name).join(' & '),
          oppClass: primary.cls, oppLevel: primary.level, oppPid: primary.pid,
          allies, enemies,
          returnIn: match.state === 'over' ? Math.max(0, Math.ceil(match.timer)) : undefined,
          fiesta: match.fiesta ? fiestaMatchInfo(sim, match, pid, myTeam) : undefined,
        };
      }
    }
  }
  const standings: Record<ArenaFormat, ArenaStanding> = {
    '1v1': arenaStanding(sim, meta, '1v1'),
    '2v2': arenaStanding(sim, meta, '2v2'),
    'fiesta': arenaStanding(sim, meta, '2v2'),
  };
  const ladders: Record<ArenaFormat, import('../world_api').ArenaLadderEntry[]> = {
    '1v1': arenaLadder(sim, '1v1'),
    '2v2': arenaLadder(sim, '2v2'),
    'fiesta': [],
  };
  const format = match?.format ?? queuedFmt;
  const readoutFormat = format ?? '1v1';
  const standing = standings[readoutFormat];
  const playerCount = (q: ArenaQueueUnit[]) => q.reduce((n, u) => n + u.pids.length, 0);
  const queueSize = format === 'fiesta' ? playerCount(sim.arenaQueueFiesta)
    : format === '2v2' ? playerCount(sim.arenaQueue2v2)
    : format === '1v1' ? sim.arenaQueue1v1.length
    : 0;
  return {
    rating: standing.rating,
    wins: standing.wins,
    losses: standing.losses,
    standings,
    format,
    queued: queuedFmt !== null,
    queueSize,
    match: matchInfo,
    ladder: ladders[readoutFormat],
    ladders,
  };
}

export function cleanUpArenaOnDisconnect(sim: Sim, pid: number): void {
  arenaDequeue(sim, pid);
  const match = sim.arenaMatches.get(pid);
  if (match) {
    const team = arenaTeamOf(sim, match, pid);
    endArenaMatch(sim, match, team === 'A' ? 'B' : team === 'B' ? 'A' : null, 'forfeit');
  }
}
