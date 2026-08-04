const functions = require('firebase-functions');
const admin = require('firebase-admin');

admin.initializeApp();

const WATCHDOG_MAX_SECONDS = 55;

function shouldEnforceCutoff(data) {
  const maxOnDurationSeconds = Number(data.maxOnDurationSeconds || 0);
  const wattage = Number(data.wattage || 0);
  const type = String(data.type || '');
  const isSafetyType = type === 'safety_appliance' || type === 'scheduled_appliance';
  const isHighPowerConfig = wattage >= 1000;
  return maxOnDurationSeconds > 0 && (isSafetyType || isHighPowerConfig);
}

async function publishSafetyAlert({ firestore, houseId, floorId, deviceId, message, elapsed, maxOnDurationSeconds }) {
  await firestore.collection('alerts').add({
    houseId,
    floorId,
    deviceId,
    message,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    acknowledged: false,
    severity: 'critical',
    type: 'SAFETY_CUTOFF',
  });

  try {
    await admin.messaging().send({
      topic: 'safety-alerts',
      notification: {
        title: 'Safety Auto Shutoff',
        body: message,
      },
      data: {
        houseId,
        floorId,
        deviceId,
        eventType: 'SAFETY_CUTOFF',
        elapsedSeconds: String(elapsed),
        maxOnDurationSeconds: String(maxOnDurationSeconds),
      },
    });
  } catch (error) {
    functions.logger.error('Failed to publish safety alert push', {
      houseId,
      floorId,
      deviceId,
      error,
    });
  }
}

async function enforceCutoffIfBreached({ firestore, houseId, floorId, deviceId, data }) {
  if (!shouldEnforceCutoff(data) || data.status !== 'ON' || !data.turnedOnAt) {
    return false;
  }

  const maxOnDurationSeconds = Number(data.maxOnDurationSeconds || 0);
  const turnedOnAt = data.turnedOnAt.toDate ? data.turnedOnAt.toDate() : new Date(data.turnedOnAt);
  const elapsed = Math.floor((Date.now() - turnedOnAt.getTime()) / 1000);

  if (elapsed <= maxOnDurationSeconds) {
    return false;
  }

  const deviceRef = firestore
    .collection('houses')
    .doc(houseId)
    .collection('floors')
    .doc(floorId)
    .collection('devices')
    .doc(deviceId);

  const latest = await deviceRef.get();
  if (!latest.exists) {
    return false;
  }

  const latestData = latest.data() || {};
  if (latestData.status !== 'ON' || !latestData.turnedOnAt) {
    return false;
  }

  const latestTurnedOnAt = latestData.turnedOnAt.toDate ? latestData.turnedOnAt.toDate() : new Date(latestData.turnedOnAt);
  const latestElapsed = Math.floor((Date.now() - latestTurnedOnAt.getTime()) / 1000);
  if (latestElapsed <= maxOnDurationSeconds) {
    return false;
  }

  const alertMessage = `${latestData.name || 'Device'} was auto-shut-off after exceeding safe duration (${latestElapsed}s > ${maxOnDurationSeconds}s).`;

  await deviceRef.update({
    status: 'OFF',
    turnedOnAt: null,
    lastUpdatedBy: 'system',
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  });

  await deviceRef.collection('usageLogs').add({
    action: 'AUTO_OFF',
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
    durationSeconds: latestElapsed,
    triggeredBy: 'system',
  });

  await publishSafetyAlert({
    firestore,
    houseId,
    floorId,
    deviceId,
    message: alertMessage,
    elapsed: latestElapsed,
    maxOnDurationSeconds,
  });

  return true;
}

exports.safetyWatchdogOnDeviceOn = functions.firestore
  .document('houses/{houseId}/floors/{floorId}/devices/{deviceId}')
  .onWrite(async (change, context) => {
    if (!change.after.exists) {
      return null;
    }

    const before = change.before.exists ? (change.before.data() || {}) : {};
    const after = change.after.data() || {};

    if (!shouldEnforceCutoff(after)) {
      return null;
    }

    const turnedOnAtChanged =
      !before.turnedOnAt ||
      String(before.turnedOnAt) !== String(after.turnedOnAt);

    const becameOn = before.status !== 'ON' && after.status === 'ON';
    if (!(becameOn || (after.status === 'ON' && turnedOnAtChanged))) {
      return null;
    }

    const maxOnDurationSeconds = Number(after.maxOnDurationSeconds || 0);
    if (maxOnDurationSeconds <= 0 || maxOnDurationSeconds > WATCHDOG_MAX_SECONDS) {
      return null;
    }

    await new Promise((resolve) => setTimeout(resolve, maxOnDurationSeconds * 1000));

    await enforceCutoffIfBreached({
      firestore: admin.firestore(),
      houseId: context.params.houseId,
      floorId: context.params.floorId,
      deviceId: context.params.deviceId,
      data: after,
    });

    return null;
  });

exports.safetyWorker = functions.pubsub.schedule('every 1 minutes').onRun(async () => {
  const firestore = admin.firestore();
  const housesSnapshot = await firestore.collection('houses').get();

  for (const houseDoc of housesSnapshot.docs) {
    const floorsSnapshot = await houseDoc.ref.collection('floors').get();

    for (const floorDoc of floorsSnapshot.docs) {
      const devicesSnapshot = await floorDoc.ref.collection('devices').get();
      for (const deviceDoc of devicesSnapshot.docs) {
        const data = deviceDoc.data();
        await enforceCutoffIfBreached({
          firestore,
          houseId: houseDoc.id,
          floorId: floorDoc.id,
          deviceId: deviceDoc.id,
          data,
        });
      }
    }
  }

  return null;
});
