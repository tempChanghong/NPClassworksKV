-- Older KV instances must not overwrite a replacement with an ordinary approval
-- or activate it after a separate revocation frees the screen.
ALTER TABLE "NpepPairing" ADD CONSTRAINT "NpepPairing_replacement_target_check" CHECK (
  "approvalSource" <> 'REPLACEMENT' OR (
    jsonb_typeof("approvalSnapshot"->'expectedDeviceId') IS NOT DISTINCT FROM 'string'
    AND "screenBindingId" IS NOT NULL
    AND ("approvalSnapshot"->>'screenBindingId') IS NOT DISTINCT FROM "screenBindingId"
    AND ("state" <> 'ACTIVATED' OR (
      "deviceId" IS NOT NULL AND ("approvalSnapshot"->>'replacementDeviceId') IS NOT DISTINCT FROM "deviceId"::text
    ))
  )
);
