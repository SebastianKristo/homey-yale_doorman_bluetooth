'use strict';

const Homey = require('homey');

// Shows who unlocked which door, how and when, as plain text capabilities so
// integrations that mirror Homey devices (e.g. into Home Assistant) pick them
// up as sensors and keep their history.
class AccessLogDevice extends Homey.Device {

  async showUnlock({ person, method, doors, time }) {
    await this.setCapabilityValue('unlocked_by', person);
    await this.setCapabilityValue('unlock_method', method);
    await this.setCapabilityValue('unlock_door', doors);
    await this.setCapabilityValue('unlock_time', time);
    await this.setCapabilityValue('last_unlock', `${person} · ${method} · ${doors} · ${time}`);
  }

  async showEvent({ person, method, outcome, time }) {
    await this.setCapabilityValue('last_event', `${person || '-'} · ${method} · ${outcome} · ${time}`);
  }

}

module.exports = AccessLogDevice;
