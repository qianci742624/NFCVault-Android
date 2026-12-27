/**
 * nfc.mjs — 原生 NFCVault 桥接封装、硬件状态模型与事件注册。
 */

import { logError } from "./storage.mjs";

export const bridge = globalThis.window?.NFCVault || null;

export const hwState = {
  nfcSupported: true,
  nfcEnabled: false,
  nfcMode: "idle",
  scanMode: false,
  writeMode: false,
  writeLabel: "",
  activeHceId: "",
  activeRootCardId: "",
  activeRootUid: "",
  deviceModel: "",
  androidSdk: 0,
  listenOnly: false,
  lastApduStatus: "",
};

export function safeBridgeCall(method, ...args) {
  try {
    if (bridge && typeof bridge[method] === "function") {
      return bridge[method](...args);
    }
  } catch (err) {
    logError(`bridge.${method}`, err);
  }
  return undefined;
}

export function registerVaultEvents(handlers) {
  window.__vaultEvents = window.__vaultEvents || {};
  Object.assign(window.__vaultEvents, handlers);
}
