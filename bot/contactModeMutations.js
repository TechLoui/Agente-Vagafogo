function createContactModeSetter({ ensureLoaded, controls, store, getConfig, setConversationStatus,
  getPendingReplies, normalizePhone, normalizeName, now = Date.now }) {
  const mutations = new Map();
  return async (jid, mode, extra = {}, options = {}) => {
    const task = (mutations.get(jid) || Promise.resolve()).catch(() => undefined).then(async () => {
      await ensureLoaded();
      let saved;
      if (mode === "bot") {
        await store.remove(jid);
        controls.delete(jid);
        saved = { jid, mode, updatedAt: now() };
      } else {
        const mergedExtra = { ...(controls.get(jid) || {}), ...extra };
        if (mode === "human") {
          const config = await getConfig();
          const minutes = Math.max(1, Math.min(1440, Number(config.humanHandoffAutoReturnMinutes || 20)));
          mergedExtra.autoReturnAt = Number.isFinite(Number(extra.autoReturnAt)) && Number(extra.autoReturnAt) > 0
            ? Number(extra.autoReturnAt) : now() + minutes * 60 * 1000;
        } else {
          mergedExtra.autoReturnAt = null;
        }
        if (options.automaticHumanHandoff) {
          if (mode !== "human") throw new Error("AUTOMATIC_HANDOFF_REQUIRES_HUMAN_MODE");
          const result = await store.saveAutomaticHumanHandoff(jid, mergedExtra);
          if (result.record) controls.set(jid, result.record);
          else controls.delete(jid);
          if (!result.applied) return null;
          saved = result.record;
        } else {
          saved = await store.save(jid, mode, mergedExtra);
          controls.set(jid, saved);
        }
      }
      const phone = normalizePhone(extra.phone);
      const name = normalizeName(extra.name);
      await setConversationStatus(jid, mode, {
        lastActivityAt: now(),
        ...(phone ? { phone } : {}), ...(name ? { name } : {}),
        ...(options.conversationStatus || {}),
      });
      if (mode !== "bot") {
        const pendingReplies = getPendingReplies();
        const pending = pendingReplies.get(jid);
        if (pending?.timer) clearTimeout(pending.timer);
        pendingReplies.delete(jid);
      }
      return saved;
    });
    mutations.set(jid, task);
    try { return await task; } finally { if (mutations.get(jid) === task) mutations.delete(jid); }
  };
}

function applyContactModeRequest(setMode, jid, mode, input = {}) {
  const automaticHumanHandoff = mode === "human" && input.updatedBy === "site_whatsapp_handoff";
  return setMode(jid, mode, {
    phone: input.phone, name: input.name, reason: input.reason, updatedBy: input.updatedBy,
    handoffPending: automaticHumanHandoff,
    handoffRequestedAt: null,
  }, { automaticHumanHandoff });
}

module.exports = { createContactModeSetter, applyContactModeRequest };
