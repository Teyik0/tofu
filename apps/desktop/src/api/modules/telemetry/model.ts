import * as v from "valibot";

export const telemetryConsentSchema = v.strictObject({ enabled: v.boolean() });
