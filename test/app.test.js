// -----------------------------------------------------------------------------
// The handlers of src/app.js, driven by the fake Gladys of the SDK: the real
// GladysIntegration with an in-memory Gladys, so the payloads are checked the
// way the core checks them. The TP-Link cloud is a fake client; no device
// answers, nothing touches a real network.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { createApp } from '../src/app.js';
import { TapoAuthError } from '../src/tapo/cloud.js';

const MINUTE_MS = 60 * 1000;

/** A TP-Link cloud listing the given devices, once the given errors are thrown. */
class FakeCloud {
  constructor(devices = [], errors = []) {
    this.devices = devices;
    this.errors = errors;
    this.token = null;
    this.calls = 0;
  }

  async getDevices() {
    this.calls += 1;
    if (this.errors.length > 0) {
      throw this.errors.shift();
    }
    return this.devices;
  }
}

const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A connected fake Gladys running the integration.
 * @param {object} t - The test context: the app stops when the test ends.
 * @param {object} [options] - `config`, cloud `devices`.
 * @returns {Promise<object>} `{ gladys, cloud, app }`.
 */
async function start(t, { config = {}, devices = [] } = {}) {
  const gladys = createFakeGladys({ selector: 'ext-tapo', config });
  const cloud = new FakeCloud(devices);
  const app = createApp(gladys, { cloud });
  t.after(() => app.shutdown());
  await gladys.connect();
  await settle();
  return { gladys, cloud, app };
}

test('without a Tapo account, the integration asks for one in four languages', async (t) => {
  const { gladys, cloud } = await start(t);
  assert.equal(cloud.calls, 0, 'the cloud is not called without credentials');
  const status = gladys.fake.connectionStatus;
  assert.equal(status.connected, false);
  assert.deepEqual(Object.keys(status.message).sort(), ['de', 'en', 'es', 'fr']);
});

test('an account with no device says so, and publishes an empty discovery', async (t) => {
  const { gladys, cloud } = await start(t, {
    config: { email: 'user@example.com', password: 'secret' },
  });
  assert.equal(cloud.calls, 1);
  assert.deepEqual(gladys.fake.discoveredDevices, []);
  assert.equal(gladys.fake.connectionStatus.connected, false);
  assert.match(gladys.fake.connectionStatus.message.en, /No device found/);
});

/**
 * Start the integration while the cloud fails, with `setTimeout` mocked.
 * @param {object} t - The test context: the app stops when the test ends.
 * @param {Error[]} errors - What the first cloud calls throw, in order.
 * @param {object[]} [devices] - What the cloud lists afterwards.
 * @param {object[]} [known] - Devices Gladys already holds.
 * @returns {Promise<object>} `{ gladys, cloud, app, wait }`, `wait(ms)` moving the clock.
 */
async function startWithFailingCloud(t, errors, devices = [], known = []) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gladys = createFakeGladys({
    selector: 'ext-tapo',
    config: { email: 'user@example.com', password: 'secret' },
    devices: known,
  });
  const cloud = new FakeCloud(devices, errors);
  const app = createApp(gladys, { cloud });
  t.after(() => app.shutdown());
  await gladys.connect();
  const wait = async (ms) => {
    t.mock.timers.tick(ms);
    // Not mocked: lets the retry the clock just started run to its end.
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { gladys, cloud, app, wait };
}

const unreachable = (count) =>
  Array.from({ length: count }, () => new Error('TAPO_CLOUD_UNREACHABLE:fetch failed'));

test('a failed discovery at startup is reported and does not prevent the polling', async (t) => {
  const { gladys, app } = await startWithFailingCloud(t, unreachable(1));
  assert.ok(app.smartManager.timer, 'the plugs, lights and sensors are polled');
  assert.ok(app.watcher.timer, 'the cameras are watched');
  const status = gladys.fake.connectionStatus;
  assert.equal(status.connected, false);
  assert.match(status.message.en, /discovery failed.*will be retried/);
  assert.deepEqual(Object.keys(status.message).sort(), ['de', 'en', 'es', 'fr']);
});

test('a failed discovery is retried after 1, 2, then every 5 minutes, until it succeeds', async (t) => {
  const { gladys, cloud, wait } = await startWithFailingCloud(t, unreachable(4));
  for (const [retries, minutes] of [1, 2, 5, 5].entries()) {
    await wait(minutes * MINUTE_MS - 1);
    assert.equal(cloud.calls, retries + 1, `no retry before ${minutes} min`);
    await wait(1);
    assert.equal(cloud.calls, retries + 2, `a retry after ${minutes} min`);
  }
  assert.match(gladys.fake.connectionStatus.message.en, /No device found/, 'back to normal');
  await wait(60 * MINUTE_MS);
  assert.equal(cloud.calls, 5, 'no retry after a success');
});

test('refused Tapo credentials are reported, not retried', async (t) => {
  const { gladys, cloud, wait } = await startWithFailingCloud(t, [
    new TapoAuthError('TAPO_INVALID_CREDENTIALS'),
  ]);
  assert.match(gladys.fake.connectionStatus.message.en, /check your Tapo email and password/);
  await wait(60 * MINUTE_MS);
  assert.equal(cloud.calls, 1);
});

test('a successful scan cancels the pending retry', async (t) => {
  const { gladys, cloud, wait } = await startWithFailingCloud(t, unreachable(1));
  await gladys.fake.scanRequest();
  await wait(60 * MINUTE_MS);
  assert.equal(cloud.calls, 2);
});

const PLUG_WITHOUT_ADDRESS = {
  cloudDeviceId: 'PLUG1',
  name: 'Prise',
  model: 'P300',
  family: 'plug',
};

test('a plug that is not found is looked for again a few times, not forever', async (t) => {
  const { gladys, cloud, wait } = await startWithFailingCloud(t, [], [PLUG_WITHOUT_ADDRESS]);
  assert.match(gladys.fake.connectionStatus.message.en, /Prise/, 'the plug is named');
  for (const [retries, minutes] of [1, 2, 5, 5, 5, 5].entries()) {
    await wait(minutes * MINUTE_MS - 1);
    assert.equal(cloud.calls, retries + 1, `no retry before ${minutes} min`);
    await wait(1);
    assert.equal(cloud.calls, retries + 2, `a retry after ${minutes} min`);
  }
  await wait(60 * MINUTE_MS);
  assert.equal(cloud.calls, 7, 'a plug still missing is left until a scan');
  await gladys.fake.scanRequest();
  assert.equal(cloud.calls, 8);
  await wait(MINUTE_MS);
  assert.equal(cloud.calls, 9, 'a scan starts the search again');
});

test('an unread plug already in Gladys is published again, without its empty poll frequency', async (t) => {
  const previous = {
    name: 'Water Heater',
    external_id: 'ext:ext-tapo:plug:CHILD1',
    poll_frequency: null,
    should_poll: false,
    features: [
      {
        name: 'Water Heater - On',
        external_id: 'ext:ext-tapo:plug:CHILD1:on',
        category: 'switch',
        type: 'binary',
        read_only: false,
        has_feedback: true,
        min: 0,
        max: 1,
      },
    ],
    params: [{ name: 'TAPO_CLOUD_DEVICE_ID', value: 'P300' }],
  };
  const { gladys, cloud, wait } = await startWithFailingCloud(
    t,
    [],
    [{ ...PLUG_WITHOUT_ADDRESS, cloudDeviceId: 'P300', name: 'P300' }],
    [previous],
  );
  assert.equal(gladys.fake.discoveredDevices.length, 1, 'Gladys accepted the known plug');
  assert.equal(gladys.fake.discoveredDevices[0].name, 'Water Heater');
  assert.equal(gladys.fake.discoveredDevices[0].poll_frequency, undefined);
  assert.doesNotMatch(gladys.fake.connectionStatus.message.en, /discovery failed/);
  await wait(MINUTE_MS);
  assert.equal(cloud.calls, 2, 'looked for again, so a new IP can still be recorded');
});

test('a scan only cancels the retry once no plug is missing', async (t) => {
  const { gladys, cloud, wait } = await startWithFailingCloud(t, [], [PLUG_WITHOUT_ADDRESS]);
  await gladys.fake.scanRequest();
  await wait(MINUTE_MS);
  assert.equal(cloud.calls, 3, 'still missing: the retry is kept');
  cloud.devices = [];
  await gladys.fake.scanRequest();
  await wait(60 * MINUTE_MS);
  assert.equal(cloud.calls, 4, 'nothing missing: no retry');
});

test('saving the configuration replaces the pending retry', async (t) => {
  const { gladys, cloud, wait } = await startWithFailingCloud(t, unreachable(2));
  await wait(MINUTE_MS / 2);
  await gladys.fake.configUpdated({ email: 'user@example.com', password: 'other' });
  assert.equal(cloud.calls, 2);
  await wait(MINUTE_MS - 1);
  assert.equal(cloud.calls, 2, 'the retry of the startup is cancelled');
  await wait(1);
  assert.equal(cloud.calls, 3, 'the failed save is retried in turn');
});

test('stopping cancels the pending retry, even after two failures at once', async (t) => {
  const { gladys, cloud, app, wait } = await startWithFailingCloud(t, unreachable(3));
  const config = { email: 'user@example.com', password: 'other' };
  await Promise.all([gladys.fake.configUpdated(config), gladys.fake.configUpdated(config)]);
  assert.equal(cloud.calls, 3);
  await app.shutdown();
  await wait(60 * MINUTE_MS);
  assert.equal(cloud.calls, 3);
});

test('stopping during a retry does not schedule another one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let release;
  const gladys = createFakeGladys({
    selector: 'ext-tapo',
    config: { email: 'user@example.com', password: 'secret' },
  });
  const app = createApp(gladys, {
    cloud: {
      token: null,
      getDevices: async () => {
        calls += 1;
        if (calls > 1) {
          await new Promise((resolve) => {
            release = resolve;
          });
        }
        throw new Error('TAPO_CLOUD_UNREACHABLE:fetch failed');
      },
    },
  });
  t.after(() => app.shutdown());
  await gladys.connect();
  t.mock.timers.tick(MINUTE_MS);
  await new Promise((resolve) => setImmediate(resolve));
  await app.shutdown();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60 * MINUTE_MS);
  assert.equal(calls, 2);
});

test('every configuration action of the manifest is wired', async (t) => {
  const { gladys } = await start(t);
  for (const key of [
    'test_connection',
    'set_device_address',
    'set_camera_account',
    'refresh_images',
  ]) {
    const ack = await gladys.fake.action(key, {});
    assert.doesNotMatch(String(ack.error), /not implemented/, key);
  }
});

test('a device created by the user is read right away, not at the next round', async (t) => {
  const { gladys, app } = await start(t);
  const calls = [];
  app.smartManager.tick = async () => calls.push('smart tick');
  app.watcher.checkDevice = async (device) => calls.push(`check ${device.name}`);
  await gladys.fake.deviceCreated({
    name: 'Prise',
    external_id: 'ext:ext-tapo:plug:PLUG1',
    features: [],
    params: [],
  });
  await gladys.fake.deviceCreated({
    name: 'Jardin',
    external_id: 'ext:ext-tapo:camera:CAM1',
    features: [],
    params: [],
  });
  assert.deepEqual(calls, ['smart tick', 'check Jardin']);
});
