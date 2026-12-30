/** 新前端统一入口：复用稳定 Host API 传输，Gateway API 与新事件 Provider 在本包内维护。 */
export { api, ApiError, openConversationStream, openHostStream } from "@hl/client/core";
export type { HostStreamHandlers, StreamHandlers } from "@hl/client/core";
export {
  setClientTransport,
  getClientTransport,
  resolveClientTransport,
  isClientTransportEligiblePath,
} from "@hl/client/core";
export type {
  ClientTransportBody,
  ClientTransportBridge,
  ClientTransportRequestInput,
  ClientTransportSseEvent,
  ClientTransportSseInput,
  ClientTransportSseStream,
} from "@hl/client/core";
export {
  initClientTransport,
  disposeClientTransport,
  isClientTransportActive,
  getClientTransportManager,
  getClientTransportSnapshot,
  subscribeClientTransport,
  openHostWebSocket,
  hostFetch,
  type ClientTransportMeta,
} from "./transport-bootstrap.ts";
export { gatewayApi, GatewayApiError } from "./gateway.ts";
export {
  compressVideo,
  formatVideoDuration,
  isUploadableVideoMime,
  normalizeVideoMime,
  MAX_DM_VIDEO_DURATION_MS,
  MAX_DM_VIDEO_SOURCE_BYTES,
  MAX_DM_VIDEO_UPLOAD_BYTES,
} from "./video-compress.ts";
export type { CompressedVideoResult } from "./video-compress.ts";
export { queryClient, createQueryClient } from "./query.ts";
export { GatewayEventsProvider, useGatewayConnection } from "./GatewayEventsProvider.tsx";
export { useGatewayEvent, useGatewayEventVersion, emitGatewayEvent } from "./gateway-events.ts";
export { useHostEvents, useHostEvent } from "./use-host-events.ts";
export {
  useActiveBot,
  useCurrentBotId,
  rememberCurrentBotId,
  type ActiveBotState,
} from "./active-bot.ts";
export * from "./transport/index.ts";
