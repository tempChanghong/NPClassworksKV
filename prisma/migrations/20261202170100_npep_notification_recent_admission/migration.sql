CREATE INDEX "NpepNotificationExposure_deviceId_exposedAt_idx"
  ON "NpepNotificationExposure"("deviceId","exposedAt");
CREATE INDEX "NpepNotificationReceipt_deviceId_receivedAt_idx"
  ON "NpepNotificationReceipt"("deviceId","receivedAt");
