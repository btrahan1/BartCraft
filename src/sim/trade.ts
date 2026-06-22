import { ITEMS } from './data';
import { dist2d, InvSlot, TradeSession } from './types';
import type { Sim } from './sim';

const TRADE_RANGE = 10;

export function tradeRequest(sim: Sim, targetPid: number, pid?: number): void {
  const r = sim.resolve(pid);
  const target = sim.players.get(targetPid);
  const targetE = sim.entities.get(targetPid);
  if (!r || !target || !targetE) return;
  if (targetPid === r.meta.entityId) return;
  if (sim.trades.has(r.meta.entityId) || sim.trades.has(targetPid)) {
    sim.error(r.meta.entityId, 'A trade is already in progress.');
    return;
  }
  if (dist2d(r.e.pos, targetE.pos) > TRADE_RANGE) {
    sim.error(r.meta.entityId, 'Target is too far away to trade.');
    return;
  }
  if (sim.hasPendingSocialInvite(targetPid)) {
    sim.error(r.meta.entityId, `${target.name} already has a pending invitation.`);
    return;
  }
  sim.tradeInvites.set(targetPid, { fromPid: r.meta.entityId, expires: sim.time + 30 });
  sim.emit({ type: 'tradeRequest', fromPid: r.meta.entityId, fromName: r.meta.name, pid: targetPid });
  sim.emit({ type: 'log', text: `You have requested to trade with ${target.name}.`, color: '#8df', pid: r.meta.entityId });
}

export function tradeAccept(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const invite = sim.tradeInvites.get(r.meta.entityId);
  if (!invite || invite.expires < sim.time) {
    sim.error(r.meta.entityId, 'The trade request has expired.');
    return;
  }
  sim.tradeInvites.delete(r.meta.entityId);
  if (!sim.players.get(invite.fromPid)) return;
  if (sim.trades.has(invite.fromPid) || sim.trades.has(r.meta.entityId)) {
    sim.error(r.meta.entityId, 'That player is already trading.');
    return;
  }
  const session: TradeSession = {
    a: invite.fromPid,
    b: r.meta.entityId,
    offerA: { items: [], copper: 0 },
    offerB: { items: [], copper: 0 },
    acceptedA: false,
    acceptedB: false,
  };
  sim.trades.set(session.a, session);
  sim.trades.set(session.b, session);
  for (const tPid of [session.a, session.b]) {
    sim.emit({ type: 'log', text: 'Trade window opened.', color: '#8df', pid: tPid });
  }
}

export function tradeSetOffer(sim: Sim, items: InvSlot[], copper: number, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const session = sim.trades.get(r.meta.entityId);
  if (!session) return;
  // validate the offer against the player's bags; merge duplicate slots so
  // the offered total per item is checked, not each slot in isolation
  const merged = new Map<string, number>();
  for (const slot of items.slice(0, 6)) {
    // slots come straight off the wire - reject anything malformed
    if (!slot || typeof slot.itemId !== 'string' || !Number.isFinite(slot.count)) continue;
    const count = Math.max(1, Math.floor(slot.count));
    const def = ITEMS[slot.itemId];
    if (!def || def.kind === 'quest') continue; // quest items are soulbound-ish
    merged.set(slot.itemId, (merged.get(slot.itemId) ?? 0) + count);
  }
  const cleaned: InvSlot[] = [];
  for (const [itemId, count] of merged) {
    if (sim.countItem(itemId, r.meta.entityId) < count) continue;
    cleaned.push({ itemId, count });
  }
  const offer = { items: cleaned, copper: Math.max(0, Math.min(Math.floor(copper), r.meta.copper)) };
  if (session.a === r.meta.entityId) session.offerA = offer;
  else session.offerB = offer;
  session.acceptedA = false;
  session.acceptedB = false;
}

export function tradeConfirm(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const session = sim.trades.get(r.meta.entityId);
  if (!session) return;
  if (session.a === r.meta.entityId) session.acceptedA = true;
  else session.acceptedB = true;
  if (!(session.acceptedA && session.acceptedB)) return;

  const metaA = sim.players.get(session.a);
  const metaB = sim.players.get(session.b);
  if (!metaA || !metaB) {
    tradeCancel(sim, session.a);
    return;
  }
  // final validation before the atomic swap
  const valid =
    session.offerA.copper <= metaA.copper &&
    session.offerB.copper <= metaB.copper &&
    offerCovered(sim, session.offerA.items, session.a) &&
    offerCovered(sim, session.offerB.items, session.b);
  if (!valid) {
    for (const tPid of [session.a, session.b]) {
      sim.error(tPid, 'Trade failed: items or money no longer available.');
    }
    closeTrade(sim, session);
    return;
  }
  // swap
  metaA.copper = metaA.copper - session.offerA.copper + session.offerB.copper;
  metaB.copper = metaB.copper - session.offerB.copper + session.offerA.copper;
  for (const s of session.offerA.items) {
    sim.removeItem(s.itemId, s.count, session.a);
    sim.addItem(s.itemId, s.count, session.b);
  }
  for (const s of session.offerB.items) {
    sim.removeItem(s.itemId, s.count, session.b);
    sim.addItem(s.itemId, s.count, session.a);
  }
  for (const tPid of [session.a, session.b]) {
    sim.emit({ type: 'log', text: 'Trade complete.', color: '#8df', pid: tPid });
    sim.emit({ type: 'tradeDone', pid: tPid });
  }
  closeTrade(sim, session);
}

export function tradeCancel(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const session = sim.trades.get(r.meta.entityId);
  if (!session) return;
  for (const tPid of [session.a, session.b]) {
    sim.emit({ type: 'log', text: 'Trade cancelled.', color: '#8df', pid: tPid });
  }
  closeTrade(sim, session);
}

// true when the player's bags cover the offered totals per item, summing
// duplicate slots: a per-slot check would let duplicates each pass alone
export function offerCovered(sim: Sim, items: InvSlot[], pid: number): boolean {
  const totals = new Map<string, number>();
  for (const s of items) totals.set(s.itemId, (totals.get(s.itemId) ?? 0) + s.count);
  for (const [itemId, count] of totals) {
    if (sim.countItem(itemId, pid) < count) return false;
  }
  return true;
}

export function closeTrade(sim: Sim, session: TradeSession): void {
  sim.trades.delete(session.a);
  sim.trades.delete(session.b);
}

export function tradeFor(sim: Sim, pid: number): TradeSession | null {
  return sim.trades.get(pid) ?? null;
}

export function updateTradesAndInvites(sim: Sim): void {
  // expire stale invites
  for (const map of [sim.partyInvites, sim.tradeInvites, sim.duelInvites]) {
    for (const [pid, invite] of map) {
      if (invite.expires < sim.time) map.delete(pid);
    }
  }
  // cancel trades when the parties drift apart
  const seen = new Set<TradeSession>();
  for (const session of sim.trades.values()) {
    if (seen.has(session)) continue;
    seen.add(session);
    const ea = sim.entities.get(session.a);
    const eb = sim.entities.get(session.b);
    if (!ea || !eb || dist2d(ea.pos, eb.pos) > TRADE_RANGE + 4 || ea.dead || eb.dead) {
      tradeCancel(sim, session.a);
    }
  }
}
