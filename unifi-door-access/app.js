'use strict';

const crypto = require('crypto');
const Homey = require('homey');
const { HomeyAPI } = require('homey-api');
const { parseUnifiEvent } = require('./lib/unifi');

const METHODS = ['face', 'fingerprint', 'nfc', 'pin', 'other'];
// UniFi often sends several events for one recognition; unlock once
// (Protect repeats the alarm while the face is still in view, ~every 10 s)
const RULE_COOLDOWN_MS = 30 * 1000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function sameToken(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

// "Sebastian" matches "Sebastian Kristo" and vice versa, case-insensitive
function samePerson(a, b) {
  const x = String(a || '').trim().toLowerCase();
  const y = String(b || '').trim().toLowerCase();
  return x === y || (x && y && (x.startsWith(`${y} `) || y.startsWith(`${x} `)));
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Whether minute-of-day `now` is inside [from, to); the window may cross midnight
function inWindow(now, from, to) {
  const a = toMinutes(from);
  const b = toMinutes(to);
  if (a === b) return false;
  return a < b ? now >= a && now < b : now >= a || now < b;
}

class UnifiAccessApp extends Homey.App {

  async onInit() {
    if (!this.homey.settings.get('webhook_token')) this.regenerateWebhookToken();
    this.eventTrigger = this.homey.flow.getTriggerCard('unifi_event');
    this.unlockTrigger = this.homey.flow.getTriggerCard('door_unlocked');
    this.lastRuleRun = new Map();
    this.log('UniFi door access started');
  }

  // Homey's Web API, to control locks that belong to other apps (Ajax, Yale, ...)
  async api() {
    if (!this.homeyApi) this.homeyApi = await HomeyAPI.createAppAPI({ homey: this.homey });
    return this.homeyApi;
  }

  // --- Time, in Homey's own time zone

  localNow() {
    const tz = this.homey.clock.getTimezone();
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date());
    const get = (t) => parts.find((p) => p.type === t).value;
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
    return { day, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
  }

  // "27.11.2026 10:20" in Homey's time zone
  formatTime(date = new Date()) {
    return new Intl.DateTimeFormat('nb-NO', {
      timeZone: this.homey.clock.getTimezone(),
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(date).replace(',', '');
  }

  // "ignored (away)" -> "ignorert (personen er borte)"
  outcomeLabel(outcome) {
    const tr = (k) => {
      const v = this.homey.__(`settings.outcome.${k}`);
      return v && !v.startsWith('settings.') ? v : null;
    };
    const m = String(outcome || '').match(/^(\w+)(?::\s*|\s*\()?(.*?)\)?$/);
    if (!m) return outcome || '';
    const word = tr(m[1]) || m[1];
    let detail = m[2];
    if (detail.startsWith('quiet hours ')) detail = `${tr('quiet hours')} ${detail.slice(12)}`;
    else if (detail) detail = tr(detail) || detail;
    return detail ? `${word} (${detail})` : word;
  }

  // Show on every log device (normally one)
  async report(fn) {
    let devices = [];
    try {
      devices = this.homey.drivers.getDriver('log').getDevices();
    } catch (err) {
      return;
    }
    await Promise.all(devices.map((d) => fn(d).catch(this.error)));
  }

  // --- Devices and presence sources offered in the settings

  async getOptions() {
    const api = await this.api();
    const [devices, users] = await Promise.all([api.devices.getDevices(), api.users.getUsers()]);
    const list = Object.values(devices);
    const byName = (a, b) => a.name.localeCompare(b.name);
    return {
      // Locks first; on/off devices too, for lock modules that show up as a relay
      locks: list.filter((d) => (d.capabilities || []).includes('locked'))
        .map((d) => ({ id: d.id, name: d.name, kind: 'lock' })).sort(byName),
      relays: list.filter((d) => !(d.capabilities || []).includes('locked') && (d.capabilities || []).includes('onoff'))
        .map((d) => ({ id: d.id, name: d.name, kind: 'onoff' })).sort(byName),
      users: Object.values(users).map((u) => ({ id: u.id, name: u.name })).sort(byName),
      switches: list.filter((d) => (d.capabilities || []).includes('onoff'))
        .map((d) => ({ id: d.id, name: d.name })).sort(byName),
    };
  }

  async deviceNames() {
    const devices = await (await this.api()).devices.getDevices().catch(() => ({}));
    const names = {};
    for (const d of Object.values(devices)) names[d.id] = d.name;
    return names;
  }

  // --- General webhook (Flow only)

  regenerateWebhookToken() {
    this.homey.settings.set('webhook_token', crypto.randomBytes(24).toString('hex'));
  }

  async baseUrl() {
    const address = await this.homey.cloud.getLocalAddress().catch(() => null);
    const host = address ? address.replace(/:80$/, '') : '<homey-ip>';
    return `http://${host}/api/app/${this.homey.manifest.id}/unifi`;
  }

  async getWebhookInfo() {
    return {
      url: `${await this.baseUrl()}/${this.homey.settings.get('webhook_token')}`,
      lastEvent: this.homey.settings.get('webhook_last_event') || null,
    };
  }

  // --- Rules: one webhook URL per person + method, unlocking one or more doors

  getRules() {
    return this.homey.settings.get('rules') || [];
  }

  saveRules(rules) {
    this.homey.settings.set('rules', rules);
  }

  async listRules() {
    const base = await this.baseUrl();
    const names = await this.deviceNames();
    return {
      rules: this.getRules().map(({ token, ...rule }) => ({
        ...rule,
        url: `${base}/${token}`,
        targetNames: rule.targets.map((id) => names[id] || '?'),
      })),
      lastEvent: this.homey.settings.get('webhook_last_event') || null,
    };
  }

  // Validates and normalises the editable parts of a rule
  parseRule(input, existing = {}) {
    const rule = { ...existing };
    if ('person' in input || !existing.person) {
      rule.person = String(input.person || '').trim();
      if (!rule.person) throw new Error(this.homey.__('settings.err_person'));
    }
    if ('method' in input || !existing.method) {
      if (!METHODS.includes(input.method)) throw new Error(this.homey.__('settings.err_method'));
      rule.method = input.method;
    }
    if ('targets' in input || !existing.targets) {
      rule.targets = (Array.isArray(input.targets) ? input.targets : []).filter(Boolean);
      if (!rule.targets.length) throw new Error(this.homey.__('settings.err_lock'));
    }
    if ('days' in input || !existing.days) {
      const days = Array.isArray(input.days) ? input.days.map(Number).filter((d) => d >= 0 && d <= 6) : [0, 1, 2, 3, 4, 5, 6];
      if (!days.length) throw new Error(this.homey.__('settings.err_days'));
      rule.days = [...new Set(days)].sort();
    }
    if ('offFrom' in input || 'offTo' in input || !('offFrom' in existing)) {
      const from = String(input.offFrom || '').trim();
      const to = String(input.offTo || '').trim();
      if ((from || to) && (!TIME_RE.test(from) || !TIME_RE.test(to) || from === to)) {
        throw new Error(this.homey.__('settings.err_time'));
      }
      rule.offFrom = from;
      rule.offTo = to;
    }
    if ('presence' in input || !existing.presence) {
      const p = input.presence || {};
      if (p.type === 'user' || p.type === 'device') {
        if (!p.id) throw new Error(this.homey.__('settings.err_presence'));
        rule.presence = { type: p.type, id: String(p.id) };
      } else {
        rule.presence = { type: 'none' };
      }
    }
    if (typeof input.enabled === 'boolean') rule.enabled = input.enabled;
    return rule;
  }

  async createRule(input) {
    const rule = this.parseRule(input);
    const rules = this.getRules();
    rules.push({
      ...rule,
      id: crypto.randomBytes(6).toString('hex'),
      token: crypto.randomBytes(24).toString('hex'),
      enabled: true,
    });
    this.saveRules(rules);
    return this.listRules();
  }

  async updateRule(id, patch) {
    const rules = this.getRules();
    const i = rules.findIndex((r) => r.id === id);
    if (i < 0) throw new Error('Not found');
    rules[i] = this.parseRule(patch, rules[i]);
    this.saveRules(rules);
    return this.listRules();
  }

  async deleteRule(id) {
    this.saveRules(this.getRules().filter((r) => r.id !== id));
    return this.listRules();
  }

  // Whether the person is home, per the rule's presence source
  async isPresent(presence) {
    const api = await this.api();
    if (presence.type === 'user') {
      const user = await api.users.getUser({ id: presence.id });
      return user.present === true;
    }
    const device = await api.devices.getDevice({ id: presence.id });
    const cap = (device.capabilitiesObj || {}).onoff;
    return !!(cap && cap.value === true);
  }

  // Decide whether a rule's webhook may unlock; returns the reason if not
  async ruleBlocker(rule, payloadEvent) {
    if (!rule.enabled) return 'disabled';
    if (payloadEvent.result && payloadEvent.result.toUpperCase() !== 'ACCESS') return `result ${payloadEvent.result}`;
    // UniFi named someone else: never unlock for the wrong person
    if (payloadEvent.person && !samePerson(payloadEvent.person, rule.person)) return `person "${payloadEvent.person}"`;
    const now = this.localNow();
    if (!rule.days.includes(now.day)) return 'day';
    if (rule.offFrom && rule.offTo && inWindow(now.minutes, rule.offFrom, rule.offTo)) {
      return `quiet hours ${rule.offFrom}-${rule.offTo}`;
    }
    if (rule.presence && rule.presence.type !== 'none') {
      // Unknown presence counts as away: never unlock on doubt
      const present = await this.isPresent(rule.presence).catch((err) => {
        this.error('Presence check failed', err.message);
        return false;
      });
      if (!present) return 'away';
    }
    const last = this.lastRuleRun.get(rule.id) || 0;
    if (Date.now() - last < RULE_COOLDOWN_MS) return 'repeat';
    return null;
  }

  // Unlock a Homey lock, or switch on a relay-type lock module
  async openTarget(deviceId) {
    const api = await this.api();
    const device = await api.devices.getDevice({ id: deviceId });
    const caps = device.capabilities || [];
    if (caps.includes('locked')) {
      await api.devices.setCapabilityValue({ deviceId, capabilityId: 'locked', value: false });
    } else if (caps.includes('onoff')) {
      await api.devices.setCapabilityValue({ deviceId, capabilityId: 'onoff', value: true });
    } else {
      throw new Error(`${device.name} can't be unlocked`);
    }
    return device.name;
  }

  async runRule(rule, payloadEvent) {
    const blocker = await this.ruleBlocker(rule, payloadEvent);
    if (blocker) return `ignored (${blocker})`;
    this.lastRuleRun.set(rule.id, Date.now());
    // Answer UniFi right away; unlocking (e.g. over Bluetooth) can take seconds
    Promise.allSettled(rule.targets.map((id) => this.openTarget(id))).then(async (results) => {
      const opened = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
      failed.forEach((m) => this.error('Unlock failed', m));
      this.storeOutcome(failed.length ? `failed: ${failed.join('; ')}` : 'unlocked');
      if (opened.length) {
        await this.report((d) => d.showUnlock({
          person: rule.person,
          method: this.homey.__(`method.${rule.method}`),
          doors: opened.join(', '),
          time: this.formatTime(),
        }));
        await this.unlockTrigger.trigger({
          person: rule.person,
          method: this.homey.__(`method.${rule.method}`),
          doors: opened.join(', '),
        }).catch(this.error);
      }
    });
    return 'unlocking';
  }

  storeOutcome(outcome) {
    const last = this.homey.settings.get('webhook_last_event');
    if (last) this.homey.settings.set('webhook_last_event', { ...last, outcome });
  }

  async onUnifiWebhook({ key, query = {}, body = {} }) {
    const rule = this.getRules().find((r) => sameToken(key, r.token));
    if (!rule && !sameToken(key, this.homey.settings.get('webhook_token'))) {
      this.log('Rejected UniFi webhook with invalid key');
      const err = new Error('Unauthorized');
      err.statusCode = 401;
      throw err;
    }

    const payloadEvent = parseUnifiEvent(body || {}, {});
    // A rule decides who and how; otherwise URL parameters, then the payload
    const event = rule
      ? { ...payloadEvent, person: rule.person, type: rule.method, result: payloadEvent.result || 'ACCESS' }
      : parseUnifiEvent(body || {}, query);

    const outcome = rule ? await this.runRule(rule, payloadEvent) : 'flow';
    this.log(`UniFi event: alarm="${event.alarm}" person="${event.person}" type=${event.type} -> ${outcome}`);
    this.homey.settings.set('webhook_last_event', { ...event, outcome, at: new Date().toISOString() });
    await this.report((d) => d.showEvent({
      person: event.person,
      method: this.homey.__(`method.${event.type}`) || event.type,
      outcome: this.outcomeLabel(outcome),
      time: this.formatTime(),
    }));
    await this.eventTrigger.trigger({ ...event, outcome }).catch(this.error);
    return { ok: true, outcome };
  }

}

module.exports = UnifiAccessApp;
module.exports.inWindow = inWindow;
module.exports.samePerson = samePerson;
