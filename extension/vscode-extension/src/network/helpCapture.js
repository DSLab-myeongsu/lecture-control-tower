// Repeated heartbeats carry the same ID until storage is acknowledged.
// Only queue one capture per ID, even if the upload is retried.
function captureHelpRequest(session, state, log) {
  const id = state.helpCaptureId;
  if (
    !session.workSharingAllowed ||
    !state.activeHelpRequestId ||
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    ) ||
    session.lastHelpCaptureId === id ||
    !session.workSnapshots?.canCaptureHelp()
  )
    return;
  try {
    if (session.workSnapshots.captureHelpRequest(id) === id)
      session.lastHelpCaptureId = id;
  } catch (error) {
    log("warn", "help_capture_failed", error);
  }
}

module.exports = { captureHelpRequest };
