'use strict';

const Homey = require('homey');

class AccessLogDriver extends Homey.Driver {

  // One log device is enough: it shows the latest unlock for all rules
  async onPairListDevices() {
    return [{
      name: this.homey.__('log.device_name'),
      data: { id: 'unifi-access-log' },
    }];
  }

}

module.exports = AccessLogDriver;
