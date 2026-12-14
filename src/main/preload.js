'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = new Set([
  'devices:changed', 'device:state', 'toast', 'lights:changed', 'profiles:changed',
  'profile:active', 'nav', 'fx:stop', 'foreground', 'saved',
]);

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r || !r.ok) throw new Error((r && r.error) || 'Unknown error');
  return r.data;
}

contextBridge.exposeInMainWorld('keyglow', {
  appInfo: () => call('app:info'),
  listDevices: () => call('devices:list'),
  rescan: () => call('devices:rescan'),
  getState: (id) => call('device:getState', id),
  setState: (id, partial) => call('device:setState', id, partial),
  setStateFast: (id, partial) => ipcRenderer.send('device:setStateFast', id, partial),
  setPerKeyFast: (id, colors) => ipcRenderer.send('device:setPerKeyFast', id, colors),
  fxState: (kind) => ipcRenderer.send('fx:state', kind || null),
  save: (id) => call('device:save', id),
  reset: (id) => call('device:reset', id),
  getSettings: () => call('settings:get'),
  setSettings: (patch) => call('settings:set', patch),
  suspendHotkeys: (on) => call('hotkeys:suspend', on),
  listProfiles: () => call('profiles:list'),
  createProfile: (name) => call('profiles:create', name),
  overwriteProfile: (id) => call('profiles:overwrite', id),
  renameProfile: (id, name) => call('profiles:rename', id, name),
  deleteProfile: (id) => call('profiles:delete', id),
  applyProfile: (id) => call('profiles:apply', id),
  exportProfiles: (id) => call('profiles:export', id),
  importProfiles: () => call('profiles:import'),
  cpu: () => call('system:cpu'),
  recentApps: () => call('system:recentApps'),
  setLights: (off) => call('lights:set', off),
  toggleLights: () => call('lights:toggle'),
  on: (channel, cb) => {
    if (!EVENTS.has(channel)) throw new Error(`Unknown event ${channel}`);
    const fn = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  },
});
