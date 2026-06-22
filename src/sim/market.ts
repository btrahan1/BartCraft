import { ITEMS } from './data';
import { dist2d, Entity, InvSlot, MarketListing, MarketCollection, MarketSave } from './types';
import type { Sim } from './sim';
import { formatMoney } from './sim';

const MARKET_RANGE = 7; // INTERACT_RANGE (5) + 2
const MARKET_MAX_LISTINGS = 12;
const MARKET_MIN_PRICE = 1;
const MARKET_MAX_PRICE = 5_000_000;
const MARKET_CUT = 0.05;
const MARKET_LISTING_DURATION = 48 * 3600;
const MARKET_WIRE_LIMIT = 120;

export function merchantEntity(sim: Sim): Entity | null {
  const e = sim.entities.get(sim.merchantId);
  return e && e.kind === 'npc' ? e : null;
}

export function nearMerchant(sim: Sim, e: Entity): boolean {
  const m = merchantEntity(sim);
  return !!m && dist2d(e.pos, m.pos) <= MARKET_RANGE;
}

export function metaByName(sim: Sim, name: string): import('./types').PlayerMeta | null {
  if (!name) return null;
  for (const m of sim.players.values()) if (m.name === name) return m;
  return null;
}

export function collectionFor(sim: Sim, key: string): MarketCollection {
  let c = sim.marketCollections.get(key);
  if (!c) {
    c = { copper: 0, items: [] };
    sim.marketCollections.set(key, c);
  }
  return c;
}

export function seedHouseListings(sim: Sim): void {
  const stock: { itemId: string; count: number; price: number }[] = [
    { itemId: 'roasted_boar', count: 5, price: 700 },
    { itemId: 'spring_water', count: 5, price: 160 },
    { itemId: 'oiled_boots', count: 1, price: 1900 },
    { itemId: 'quilted_trousers', count: 1, price: 2400 },
    { itemId: 'greyjaw_pelt_cloak', count: 1, price: 2900 },
    { itemId: 'roadwardens_helm', count: 1, price: 2200 },
    { itemId: 'wayfarers_hood', count: 1, price: 2000 },
    { itemId: 'acolytes_circlet', count: 1, price: 2000 },
    { itemId: 'reinforced_pauldrons', count: 1, price: 2400 },
    { itemId: 'embroidered_mantle', count: 1, price: 1900 },
    { itemId: 'sturdy_belt', count: 1, price: 1700 },
    { itemId: 'silk_sash', count: 1, price: 1700 },
    { itemId: 'roughspun_gloves', count: 1, price: 1500 },
    { itemId: 'tradesman_hatchet', count: 1, price: 2300 },
    { itemId: 'drovers_staff', count: 1, price: 2500 },
    { itemId: 'caravan_warden_dirk', count: 1, price: 2400 },
    { itemId: 'outrider_brigandine', count: 1, price: 2600 },
    { itemId: 'caravan_quilted_vest', count: 1, price: 1800 },
    { itemId: 'outrider_legguards', count: 1, price: 2100 },
    { itemId: 'pilgrims_leggings', count: 1, price: 1700 },
    { itemId: 'outrider_sabatons', count: 1, price: 1900 },
  ];
  for (const s of stock) {
    if (!ITEMS[s.itemId]) continue;
    sim.marketListings.push({
      id: sim.nextListingId++, sellerKey: '', sellerName: 'The Merchant',
      itemId: s.itemId, count: s.count, price: s.price, expiresAt: Infinity, house: true,
    });
  }
}

export function marketSearch(sim: Sim, query: string, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  r.meta.marketFilter = (query ?? '').slice(0, 40);
}

export function marketList(sim: Sim, itemId: string, count: number, price: number, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const { meta, e: p } = r;
  if (p.dead) return;
  if (!nearMerchant(sim, p)) {
    sim.error(meta.entityId, 'You must bring your goods to the Merchant.');
    return;
  }
  const def = ITEMS[itemId];
  if (!def) return;
  if (def.kind === 'quest') {
    sim.error(meta.entityId, 'The Merchant will not broker quest items.');
    return;
  }
  if (def.noMarketList) {
    sim.error(meta.entityId, 'That item cannot be listed on the World Market.');
    return;
  }
  if (!Number.isFinite(count)) {
    sim.error(meta.entityId, 'Name how many you wish to sell.');
    return;
  }
  const want = Math.max(1, Math.floor(count));
  if (sim.countItem(itemId, meta.entityId) < want) {
    sim.error(meta.entityId, 'You do not have that many to sell.');
    return;
  }
  const ask = Math.floor(price);
  if (!Number.isFinite(ask) || ask < MARKET_MIN_PRICE) {
    sim.error(meta.entityId, 'Name a price of at least 1 copper.');
    return;
  }
  if (ask > MARKET_MAX_PRICE) {
    sim.error(meta.entityId, 'That price is beyond what the Merchant will broker.');
    return;
  }
  const mine = sim.marketListings.reduce((n, l) => n + (!l.house && l.sellerKey === meta.name ? 1 : 0), 0);
  if (mine >= MARKET_MAX_LISTINGS) {
    sim.error(meta.entityId, `You may keep at most ${MARKET_MAX_LISTINGS} goods on the market at once.`);
    return;
  }
  sim.removeItem(itemId, want, meta.entityId); // escrow
  sim.marketListings.push({
    id: sim.nextListingId++, sellerKey: meta.name, sellerName: meta.name,
    itemId, count: want, price: ask, expiresAt: sim.time + MARKET_LISTING_DURATION, house: false,
  });
  sim.emit({ type: 'loot', text: `Listed ${def.name}${want > 1 ? ' x' + want : ''} on the World Market for ${formatMoney(ask)}.`, pid: meta.entityId });
}

export function marketBuy(sim: Sim, listingId: number, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const { meta, e: p } = r;
  if (p.dead) return;
  if (!nearMerchant(sim, p)) {
    sim.error(meta.entityId, 'You are too far from the Merchant.');
    return;
  }
  const idx = sim.marketListings.findIndex((l) => l.id === listingId);
  if (idx < 0) {
    sim.error(meta.entityId, 'That listing is no longer available.');
    return;
  }
  const listing = sim.marketListings[idx];
  const def = ITEMS[listing.itemId];
  if (!def) {
    sim.marketListings.splice(idx, 1);
    return;
  }
  if (!listing.house && listing.sellerKey === meta.name) {
    sim.error(meta.entityId, 'That is your own listing - cancel it to reclaim it.');
    return;
  }
  if (meta.copper < listing.price) {
    sim.error(meta.entityId, 'You cannot afford that.');
    return;
  }
  meta.copper -= listing.price;
  sim.addItem(listing.itemId, listing.count, meta.entityId);
  if (!listing.house) {
    const proceeds = Math.max(0, Math.floor(listing.price * (1 - MARKET_CUT)));
    collectionFor(sim, listing.sellerKey).copper += proceeds;
    sim.marketListings.splice(idx, 1);
    const sellerMeta = metaByName(sim, listing.sellerKey);
    if (sellerMeta) {
      sim.emit({
        type: 'loot',
        text: `${meta.name} bought your ${def.name} for ${formatMoney(listing.price)}: collect ${formatMoney(proceeds)} from the Merchant.`,
        pid: sellerMeta.entityId
      });
    }
  }
  sim.emit({ type: 'loot', text: `Bought ${def.name}${listing.count > 1 ? ' x' + listing.count : ''} for ${formatMoney(listing.price)}.`, pid: meta.entityId });
}

export function marketCancel(sim: Sim, listingId: number, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const { meta, e: p } = r;
  if (!nearMerchant(sim, p)) {
    sim.error(meta.entityId, 'You are too far from the Merchant.');
    return;
  }
  const idx = sim.marketListings.findIndex((l) => l.id === listingId);
  if (idx < 0) return;
  const listing = sim.marketListings[idx];
  if (listing.house || listing.sellerKey !== meta.name) {
    sim.error(meta.entityId, 'That is not your listing.');
    return;
  }
  sim.marketListings.splice(idx, 1);
  sim.addItem(listing.itemId, listing.count, meta.entityId);
  const def = ITEMS[listing.itemId];
  sim.emit({ type: 'loot', text: `Reclaimed ${def?.name ?? listing.itemId}${listing.count > 1 ? ' x' + listing.count : ''} from the market.`, pid: meta.entityId });
}

export function marketCollect(sim: Sim, pid?: number): void {
  const r = sim.resolve(pid);
  if (!r) return;
  const { meta, e: p } = r;
  if (!nearMerchant(sim, p)) {
    sim.error(meta.entityId, 'You are too far from the Merchant.');
    return;
  }
  const col = sim.marketCollections.get(meta.name);
  if (!col || (col.copper <= 0 && col.items.length === 0)) {
    sim.error(meta.entityId, 'You have nothing to collect.');
    return;
  }
  if (col.copper > 0) {
    meta.copper += col.copper;
    sim.emit({ type: 'loot', text: `You collect ${formatMoney(col.copper)} from the Merchant.`, pid: meta.entityId });
  }
  for (const s of col.items) sim.addItem(s.itemId, s.count, meta.entityId);
  sim.marketCollections.delete(meta.name);
}

export function updateMarket(sim: Sim): void {
  if (sim.tickCount % 20 !== 0) return;
  for (let i = sim.marketListings.length - 1; i >= 0; i--) {
    const l = sim.marketListings[i];
    if (l.house || sim.time < l.expiresAt) continue;
    sim.marketListings.splice(i, 1);
    collectionFor(sim, l.sellerKey).items.push({ itemId: l.itemId, count: l.count });
    const sellerMeta = metaByName(sim, l.sellerKey);
    if (sellerMeta) {
      const def = ITEMS[l.itemId];
      sim.emit({
        type: 'log',
        text: `Your market listing of ${def?.name ?? l.itemId} expired and waits at the Merchant.`,
        color: '#caa472',
        pid: sellerMeta.entityId
      });
    }
  }
}

export function marketInfoFor(sim: Sim, pid: number): import('../world_api').MarketInfo | null {
  const meta = sim.players.get(pid);
  const e = sim.entities.get(pid);
  if (!meta || !e) return null;
  if (!nearMerchant(sim, e)) return null;
  const filter = meta.marketFilter.trim().toLowerCase();
  const matched = filter
    ? sim.marketListings.filter((l) => {
        const name = (ITEMS[l.itemId]?.name ?? l.itemId).toLowerCase();
        return name.includes(filter) || l.itemId.toLowerCase().includes(filter);
      })
    : sim.marketListings;
  const sorted = [...matched].sort((a, b) => {
    const na = ITEMS[a.itemId]?.name ?? a.itemId;
    const nb = ITEMS[b.itemId]?.name ?? b.itemId;
    return na.localeCompare(nb) || a.price - b.price;
  });
  const isMine = (l: MarketListing) => !l.house && l.sellerKey === meta.name;
  const mineSorted = sorted.filter(isMine);
  const others = sorted.filter((l) => !isMine(l));
  const wired = [...mineSorted, ...others.slice(0, Math.max(0, MARKET_WIRE_LIMIT - mineSorted.length))];
  const listings = wired.map((l) => ({
    id: l.id, sellerName: l.sellerName, itemId: l.itemId, count: l.count,
    price: l.price, mine: isMine(l), house: l.house,
  }));
  const col = sim.marketCollections.get(meta.name);
  const myListingCount = sim.marketListings.reduce((n, l) => n + (!l.house && l.sellerKey === meta.name ? 1 : 0), 0);
  return {
    listings,
    totalCount: matched.length,
    filter: meta.marketFilter,
    collectionCopper: col?.copper ?? 0,
    collectionItems: col ? col.items.map((s) => ({ ...s })) : [],
    cutPct: Math.round(MARKET_CUT * 100),
    maxListings: MARKET_MAX_LISTINGS,
    myListingCount,
  };
}

export function serializeMarket(sim: Sim): MarketSave {
  return {
    listings: sim.marketListings.filter((l) => !l.house).map((l) => ({
      id: l.id, sellerKey: l.sellerKey, sellerName: l.sellerName, itemId: l.itemId,
      count: l.count, price: l.price,
      secondsLeft: Number.isFinite(l.expiresAt) ? Math.max(0, Math.round(l.expiresAt - sim.time)) : MARKET_LISTING_DURATION,
    })),
    collections: [...sim.marketCollections.entries()].map(([key, c]) => ({
      key, copper: c.copper, items: c.items.map((s) => ({ ...s })),
    })),
    nextListingId: sim.nextListingId,
  };
}

export function loadMarket(sim: Sim, save: MarketSave | null | undefined): void {
  if (!save) return;
  for (const l of save.listings ?? []) {
    if (!l || typeof l.itemId !== 'string' || !ITEMS[l.itemId]) continue;
    sim.marketListings.push({
      id: l.id, sellerKey: String(l.sellerKey ?? ''), sellerName: String(l.sellerName ?? l.sellerKey ?? '?'),
      itemId: l.itemId, count: Math.max(1, l.count | 0),
      price: Math.max(MARKET_MIN_PRICE, Math.min(MARKET_MAX_PRICE, Math.floor(l.price) || MARKET_MIN_PRICE)),
      expiresAt: sim.time + (Number.isFinite(l.secondsLeft) ? Math.max(0, l.secondsLeft) : MARKET_LISTING_DURATION),
      house: false,
    });
  }
  for (const c of save.collections ?? []) {
    if (!c || typeof c.key !== 'string') continue;
    sim.marketCollections.set(c.key, {
      copper: Math.max(0, Math.floor(c.copper) || 0),
      items: (c.items ?? []).filter((s) => s && ITEMS[s.itemId]).map((s) => ({ itemId: s.itemId, count: Math.max(1, s.count | 0) })),
    });
  }
  const maxId = sim.marketListings.reduce((m, l) => Math.max(m, l.id + 1), 1);
  sim.nextListingId = Math.max(sim.nextListingId, save.nextListingId ?? 1, maxId);
}
