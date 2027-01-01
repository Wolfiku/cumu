'use strict';

// Repairs the systemd service of existing installations (see repair_service in
// update.sh). Updates are applied by the cumu-update that is already installed,
// which knows nothing about the repair, but every version of it runs `npm ci`
// between unpacking the new release and restarting the service.
// Does nothing in Docker, in development or without root.

const fs   = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const INSTALL_DIR = '/opt/cumu'; // the only folder cumu-update works on

if (process.platform === 'linux'
    && process.getuid() === 0
    && path.resolve(__dirname, '..') === INSTALL_DIR
    && fs.existsSync('/etc/systemd/system/cumu.service')) {
  spawnSync('bash', [path.join(__dirname, 'update.sh'), '--repair-service'], { stdio: 'inherit' });
}
