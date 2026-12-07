function startAgentLoopRuntime({ tick, refreshTelemetry, startStandby, startDiagnostics,
  pollIntervalMs, telemetryIntervalMs, schedule = setInterval, onError = () => {} }) {
  const run = (label, work) => {
    try { Promise.resolve(work()).catch((error) => onError(label, error)); }
    catch (error) { onError(label, error); }
  };
  const pollTimer = schedule(() => run("transport", tick), pollIntervalMs);
  const telemetryTimer = schedule(() => run("telemetry", refreshTelemetry), telemetryIntervalMs);
  run("transport", tick);
  run("telemetry", refreshTelemetry);
  if (startDiagnostics) run("diagnostics", startDiagnostics);
  if (startStandby) run("standby", startStandby);
  return { pollTimer, telemetryTimer };
}

module.exports = { startAgentLoopRuntime };
