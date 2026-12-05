// One shared copy of each kind of data, loaded when an app first asks for it
// and reloaded when the server says it changed. Apps subscribe to what they show.

import { getJson } from './util.js';

const URLS = {
  vault: '/api/vault',
  news: '/api/news',
  world: '/api/world',
  latvia: '/api/latvia',
  agents: '/api/agents',
  settings: '/api/settings',
  activity: '/api/activity',
  markets: '/api/markets',
  today: '/api/today',
  localai: '/api/localai',
  videos: '/api/videos',
  warnings: '/api/warnings',
  fraud: '/api/fraud',
};

const data = {};
const errors = {};
const subs = new Map();
const loading = new Map();

const emit = (key) => { for (const fn of subs.get(key) || []) { try { fn(data[key]); } catch (e) { console.error(e); } } };

export const get = (key) => data[key];
export const error = (key) => errors[key] || '';
export const has = (key) => key in data;

export function set(key, value) {
  data[key] = value;
  emit(key);
}

export function on(key, fn) {
  if (!subs.has(key)) subs.set(key, new Set());
  subs.get(key).add(fn);
  return () => subs.get(key).delete(fn);
}

export function load(key) {
  if (loading.has(key)) return loading.get(key);
  const p = getJson(URLS[key])
    .then((v) => { data[key] = v; delete errors[key]; })
    .catch((e) => { errors[key] = e.message; })
    .finally(() => { loading.delete(key); emit(key); });
  loading.set(key, p);
  return p;
}

// Load once; later changes arrive through reload().
export function ensure(key) {
  if (!(key in data) && !loading.has(key)) load(key);
  return data[key];
}

// Reload only what someone has already asked for.
export function reload(key) {
  if (key in data || loading.has(key) || errors[key]) load(key);
}
