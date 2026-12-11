import React from "react";
import { io } from "socket.io-client";
import { IonIcon } from "@ionic/react";
import {
  arrowDownOutline,
  attachOutline,
  cloudUploadOutline,
  copyOutline,
  imagesOutline,
  keyOutline,
  lockClosedOutline,
  qrCodeOutline,
  refreshOutline,
  sendOutline,
  shareSocialOutline,
  shieldCheckmarkOutline,
  terminalOutline,
  timeOutline,
  trashOutline,
} from "ionicons/icons/index.js";

import ApiClient, { API_ORIGIN, API_PATH } from "../apiclient/apiClient.js";
import ApiAccess from "../components/ApiAccess.js";
import Brand from "../components/Brand.js";
import Message from "../components/Message.js";
import ShareSession from "../components/ShareSession.js";
import UploadProgress from "../components/UploadProgress.js";
import { MessageTooLargeError } from "../crypto/envelope.js";
import { interruptedUploads, uploadFile } from "../services/uploader.js";
import { SOCKET_EVENTS } from "../shared/protocol.js";
import { copyText } from "../utils/clipboard.js";
import { showDialog, toast } from "../utils/feedback.js";
import { createFilePicker } from "../utils/filePicker.js";
import {
  createPendingTextMessage,
  DELIVERY_STATUS,
  messagesMatch,
  reconcileIncomingMessage,
  reconcileMessageHistory,
  removeLocalMessage,
  updateLocalDeliveryStatus,
} from "../utils/messageState.js";
import { DRAFT_PREFIX, isRemembered } from "../utils/keyStore.js";
import { layoutMessages } from "../utils/messageGroups.js";
import { sessionUrl } from "../utils/sessionLinks.js";
import {
  createQueuedUploads,
  summarizeUploadQueue,
  UPLOAD_PHASES,
} from "../utils/uploadQueue.js";
import { formatBytes } from "../utils/uploadProgress.js";
import { installSessionViewport } from "../utils/viewport.js";
import "./Session.scss";

const ACCESS_ERRORS = new Set(["INCORRECT_PASSWORD", "ROOM_NOT_FOUND"]);
const SEND_MODIFIER = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

class Session extends React.Component {
  socket = null;
  incoming = Promise.resolve();
  deletedMessageIds = new Set();
  deletionRequests = new Set();
  uploadQueue = Promise.resolve();
  mainRef = React.createRef();
  textareaRef = React.createRef();
  filePickerHostRef = React.createRef();
  filePicker = null;
  dragDepth = 0;
  hasConnected = false;
  hasMounted = false;
  reconnectTimer = null;
  uploadCleanupTimer = null;
  viewportCleanup = () => {};
  uploadGeneration = 0;
  announcedUploadGeneration = 0;

  constructor(props) {
    super(props);
    const { sessionId } = props.vault;
    this.state = {
      messages: [],
      deletingMessageIds: [],
      textboxText: this.loadDraft(sessionId),
      serverConfig: null,
      uploads: [],
      unfinished: interruptedUploads(sessionId),
      connectionStatus: "connecting",
      historyLoaded: false,
      isDraggingFiles: false,
      hasUnseenMessages: false,
    };
  }

  get vault() {
    return this.props.vault;
  }

  get sessionId() {
    return this.props.vault.sessionId;
  }

  componentDidMount() {
    this.hasMounted = true;
    this.connectSocket();
    this.filePicker = createFilePicker(
      this.filePickerHostRef.current,
      this.uploadFiles,
      (error) => {
        console.error("file selection failed", error);
        toast("Could not add the selected files. Please try again.", {
          duration: 4000,
          tone: "error",
        });
      }
    );
    this.viewportCleanup = installSessionViewport();
    this.loadSessionHistory();
    ApiClient.getConfig()
      .then(
        (serverConfig) => this.hasMounted && this.setState({ serverConfig })
      )
      .catch((error) => console.error("server configuration failed", error));
    this.addDragDropListener();
    this.resizeComposer();
  }

  componentWillUnmount() {
    this.hasMounted = false;
    this.filePicker?.dispose();
    this.viewportCleanup();
    this.removeDragDropListener();
    window.clearTimeout(this.uploadCleanupTimer);
    window.clearTimeout(this.reconnectTimer);
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
  }

  connectSocket() {
    const { roomId, token } = this.vault;
    this.socket = io(API_ORIGIN, {
      path: `${API_PATH}/socket.io/`,
      auth: { roomId, token },
    });

    this.socket.on("connect", () => {
      const isReconnect = this.hasConnected;
      this.hasConnected = true;
      this.setState({ connectionStatus: "connected" });
      if (isReconnect) this.loadSessionHistory({ silent: true });
    });

    this.socket.on("disconnect", (reason) => {
      if (!this.hasMounted || reason === "io client disconnect") return;
      this.setState({ connectionStatus: "offline" });
    });

    this.socket.on("connect_error", (error) => {
      if (!this.hasMounted) return;
      const code = error.data?.code;
      if (ACCESS_ERRORS.has(code)) {
        this.props.onAccessLost(code);
        return;
      }
      this.setState({ connectionStatus: "offline" });
      // The server refused this attempt (for example, rate limiting), so
      // Socket.IO will not retry on its own.
      if (!this.socket.active) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = window.setTimeout(
          () => this.socket?.connect(),
          code === "TOO_MANY_ATTEMPTS" ? 60000 : 5000
        );
      }
    });

    this.socket.on(SOCKET_EVENTS.messageCreated, (record) => {
      this.incoming = this.incoming
        .then(async () =>
          this.receiveMessage(await this.vault.openRecord(record))
        )
        .catch((error) => console.error("message could not be shown", error));
    });
    this.socket.on(SOCKET_EVENTS.messageDeleted, ({ id }) =>
      this.receiveMessageDeletion(id)
    );
    this.socket.on(SOCKET_EVENTS.roomCleared, () => {
      this.setState((state) => ({
        messages: state.messages.filter((message) => message.deliveryStatus),
      }));
    });
  }

  handleRequestError(error) {
    if (ACCESS_ERRORS.has(error?.code)) {
      this.props.onAccessLost(error.code);
      return true;
    }
    return false;
  }

  removeDragDropListener = () => {};

  draftStorageKey = (sessionId = this.sessionId) =>
    `${DRAFT_PREFIX}${sessionId}`;

  // Drafts stay on this device, and only for sessions it remembers.
  loadDraft = (sessionId) => {
    if (!isRemembered(sessionId)) return "";
    try {
      return window.localStorage.getItem(this.draftStorageKey(sessionId)) || "";
    } catch {
      return "";
    }
  };

  persistDraft = (text) => {
    if (!isRemembered(this.sessionId)) return;
    try {
      const key = this.draftStorageKey();
      if (text) window.localStorage.setItem(key, text);
      else window.localStorage.removeItem(key);
    } catch {
      // Draft persistence is a convenience and should never block composing.
    }
  };

  handleTextChange = (event) => {
    const textboxText = event.target.value;
    this.persistDraft(textboxText);
    this.setState({ textboxText }, this.resizeComposer);
  };

  resizeComposer = () => {
    const textarea = this.textareaRef.current;
    if (!textarea) return;
    // An empty box keeps its one-line height even if the placeholder wraps.
    if (!textarea.value) {
      textarea.style.height = "";
      return;
    }
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
  };

  sendFile = () => {
    this.filePicker?.open();
  };

  copySessionLink = async () => {
    try {
      await copyText(sessionUrl(this.sessionId));
      toast("Session link copied. Send the password separately.", {
        duration: 3200,
        tone: "success",
      });
    } catch {
      toast("Could not copy the session link.", { tone: "error" });
    }
  };

  shareSession = () => {
    showDialog({
      icon: shareSocialOutline,
      eyebrow: "Share",
      title: "Open on another device",
      size: "compact",
      hideConfirm: true,
      content: <ShareSession sessionId={this.sessionId} />,
    });
  };

  showApiAccess = () => {
    showDialog({
      icon: terminalOutline,
      eyebrow: "Scripts and agents",
      title: "Command line and MCP",
      size: "wide",
      hideConfirm: true,
      content: <ApiAccess sessionId={this.sessionId} />,
    });
  };

  lockSession = async () => {
    const result = await showDialog({
      icon: lockClosedOutline,
      eyebrow: "Lock",
      title: "Lock this session?",
      description:
        "This device will forget the session key. You'll need the password to open it here again. Messages and files stay in the session for other devices.",
      showCancel: true,
      confirmLabel: "Lock session",
      cancelLabel: "Stay unlocked",
    });
    if (result.isConfirmed && this.hasMounted) this.props.onLock();
  };

  async clearSession() {
    const result = await showDialog({
      icon: trashOutline,
      tone: "danger",
      eyebrow: "Permanent action",
      title: "Clear this session?",
      description:
        "Every message and file in this session will be permanently removed for all devices. This cannot be undone.",
      showCancel: true,
      confirmLabel: "Clear session",
      cancelLabel: "Keep everything",
    });
    if (!result.isConfirmed) return;

    try {
      await ApiClient.clearRoom(this.vault.roomId, this.vault.token);
      toast("Session cleared.", { tone: "success" });
      this.setState((state) => ({
        messages: state.messages.filter((message) => message.deliveryStatus),
      }));
    } catch (error) {
      if (this.handleRequestError(error)) return;
      console.error("session could not be cleared", error);
      toast("Could not clear the session. Please try again.", {
        tone: "error",
      });
    }
  }

  receiveMessageDeletion = (messageId) => {
    this.deletedMessageIds.add(messageId);
    if (this.hasMounted) {
      this.setState((state) => ({
        messages: state.messages.filter((message) => message.id !== messageId),
      }));
    }
  };

  deleteMessage = async (message) => {
    if (this.deletionRequests.has(message.id)) return;
    this.deletionRequests.add(message.id);
    try {
      const result = await showDialog({
        icon: trashOutline,
        tone: "danger",
        title: "Delete this item?",
        description:
          message.data.type === "file"
            ? `“${message.data.filename}” will be permanently removed for every device in this session.`
            : "This item will be permanently removed for every device in this session.",
        showCancel: true,
        confirmLabel: "Delete",
        cancelLabel: "Keep it",
      });
      if (!result.isConfirmed || !this.hasMounted) return;
      this.setState((state) => ({
        deletingMessageIds: [...state.deletingMessageIds, message.id],
      }));
      try {
        await ApiClient.deleteMessage(
          this.vault.roomId,
          this.vault.token,
          message.id
        );
      } catch (error) {
        // Another device or the retention sweep may have removed it already.
        if (error.status !== 404) throw error;
      }
      this.receiveMessageDeletion(message.id);
      if (this.hasMounted) toast("Deleted.", { tone: "success" });
    } catch (error) {
      if (this.handleRequestError(error)) return;
      if (this.hasMounted) {
        toast("Could not delete the item. Please try again.", {
          tone: "error",
        });
      }
    } finally {
      this.deletionRequests.delete(message.id);
      if (this.hasMounted) {
        this.setState((state) => ({
          deletingMessageIds: state.deletingMessageIds.filter(
            (id) => id !== message.id
          ),
        }));
      }
    }
  };

  uploadFiles = (files) => {
    const pendingUploads = createQueuedUploads(files);
    if (!pendingUploads.length) return Promise.resolve();

    window.clearTimeout(this.uploadCleanupTimer);
    this.uploadGeneration += 1;
    const queuedUpload = new Promise((resolve, reject) => {
      this.setState(
        (state) => ({ uploads: [...state.uploads, ...pendingUploads] }),
        () => this.queueUploadBatch(pendingUploads).then(resolve, reject)
      );
    });

    if (pendingUploads.length > 1) {
      toast(
        `${pendingUploads.length} files added. They'll upload one at a time.`,
        {
          tone: "info",
        }
      );
    }
    return queuedUpload;
  };

  // Uploads run one file at a time, in the order they were added.
  queueUploadBatch = (uploads) => {
    const queuedUpload = this.uploadQueue.then(() =>
      this.performUploads(uploads)
    );
    this.uploadQueue = queuedUpload.catch(() => {});
    return queuedUpload;
  };

  updateUpload = (id, changes, callback) => {
    if (!this.hasMounted) {
      callback?.();
      return;
    }
    this.setState(
      (state) => ({
        uploads: state.uploads.map((upload) =>
          upload.id === id ? { ...upload, ...changes } : upload
        ),
      }),
      callback
    );
  };

  async performUploads(uploads) {
    for (const upload of uploads) {
      const queuedUpload = this.state.uploads.find(
        (candidate) => candidate.id === upload.id
      );
      if (!queuedUpload || queuedUpload.phase !== UPLOAD_PHASES.queued) {
        continue;
      }
      if (!this.hasMounted) break;

      this.updateUpload(upload.id, {
        phase: UPLOAD_PHASES.preparing,
        uploadedBytes: 0,
        confirmedBytes: 0,
        progress: 0,
        speedBytesPerSecond: 0,
        etaSeconds: null,
        error: null,
      });

      try {
        const record = await uploadFile(this.vault, upload.file, {
          name: upload.filename,
          onProgress: (progress) => this.updateUpload(upload.id, progress),
        });
        if (record) this.receiveMessage(await this.vault.openRecord(record));
        await new Promise((resolve) =>
          this.updateUpload(
            upload.id,
            {
              phase: UPLOAD_PHASES.complete,
              uploadedBytes: upload.totalBytes,
              confirmedBytes: upload.totalBytes,
              progress: 1,
              speedBytesPerSecond: 0,
              etaSeconds: 0,
            },
            resolve
          )
        );
      } catch (error) {
        if (this.handleRequestError(error)) return;
        console.error("file upload failed", error);
        await new Promise((resolve) =>
          this.updateUpload(
            upload.id,
            {
              phase: UPLOAD_PHASES.failed,
              speedBytesPerSecond: 0,
              etaSeconds: null,
              error: error.message || "Upload failed",
            },
            resolve
          )
        );
        toast(`Upload failed: ${upload.filename} (${error.message})`, {
          duration: 5000,
          tone: "error",
        });
      }
    }

    this.finishUploadQueue();
  }

  finishUploadQueue = () => {
    if (!this.hasMounted) return;
    this.setState({ unfinished: interruptedUploads(this.sessionId) });
    const summary = summarizeUploadQueue(this.state.uploads);
    if (summary.queuedCount || summary.activeCount) return;
    if (this.announcedUploadGeneration === this.uploadGeneration) return;

    this.announcedUploadGeneration = this.uploadGeneration;
    if (summary.failedCount) {
      toast(
        `${summary.completedCount} uploaded · ${summary.failedCount} failed.`,
        {
          duration: 5000,
          tone: "warning",
        }
      );
      return;
    }

    toast(
      `${summary.completedCount} ${
        summary.completedCount === 1 ? "file" : "files"
      } encrypted and uploaded.`,
      { tone: "success" }
    );
    const completedGeneration = this.uploadGeneration;
    this.uploadCleanupTimer = window.setTimeout(() => {
      if (completedGeneration !== this.uploadGeneration) return;
      this.setState((state) => {
        const current = summarizeUploadQueue(state.uploads);
        return current.queuedCount || current.activeCount
          ? null
          : { uploads: [] };
      });
    }, 4000);
  };

  retryUpload = (id) => {
    const upload = this.state.uploads.find(
      (candidate) =>
        candidate.id === id && candidate.phase === UPLOAD_PHASES.failed
    );
    if (!upload) return;

    window.clearTimeout(this.uploadCleanupTimer);
    this.uploadGeneration += 1;
    this.updateUpload(
      id,
      {
        phase: UPLOAD_PHASES.queued,
        uploadedBytes: 0,
        confirmedBytes: 0,
        progress: 0,
        speedBytesPerSecond: 0,
        etaSeconds: null,
        error: null,
      },
      () => this.queueUploadBatch([upload])
    );
  };

  removeQueuedUpload = (id) => {
    this.setState((state) => ({
      uploads: state.uploads.filter(
        (upload) => upload.id !== id || upload.phase !== UPLOAD_PHASES.queued
      ),
    }));
  };

  dismissUploadQueue = () => {
    const summary = summarizeUploadQueue(this.state.uploads);
    if (!summary.activeCount && !summary.queuedCount) {
      window.clearTimeout(this.uploadCleanupTimer);
      this.setState({ uploads: [] });
    }
  };

  handlePaste = async (event) => {
    const imageItem = Array.from(event.clipboardData?.items || []).find(
      (item) => item.kind === "file" && item.type.startsWith("image/")
    );
    const image = imageItem?.getAsFile();
    if (!image) return;
    event.preventDefault();

    const previewUrl = URL.createObjectURL(image);
    try {
      const result = await showDialog({
        icon: imagesOutline,
        eyebrow: "Clipboard image",
        title: "Send this image?",
        description: "It will be encrypted on this device before upload.",
        image: { src: previewUrl, alt: "Clipboard image preview" },
        showCancel: true,
        confirmLabel: "Encrypt and send",
        cancelLabel: "Cancel",
      });
      if (result.isConfirmed) await this.uploadFiles([image]);
    } finally {
      URL.revokeObjectURL(previewUrl);
    }
  };

  sendTextMessage = () => {
    const text = this.state.textboxText;
    if (!text.trim()) return;

    const pendingMessage = createPendingTextMessage({
      text,
      sender: this.vault.sender(),
    });
    this.persistDraft("");
    this.setState(
      (state) => ({
        messages: [...state.messages, pendingMessage],
        textboxText: "",
        hasUnseenMessages: false,
      }),
      () => {
        this.resizeComposer();
        this.scrollToBottom();
      }
    );
    this.deliverTextMessage(pendingMessage);
  };

  deliverTextMessage = async (message) => {
    try {
      const envelope = await this.vault.sealText(message.data.text);
      const record = await ApiClient.postMessage(
        this.vault.roomId,
        this.vault.token,
        {
          clientId: message.clientId,
          envelope,
        }
      );
      if (!this.hasMounted) return;
      this.receiveMessage(await this.vault.openRecord(record));
    } catch (error) {
      if (!this.hasMounted || this.handleRequestError(error)) return;
      if (error instanceof MessageTooLargeError) {
        toast("This message is too long. Send it as a file instead.", {
          tone: "error",
          duration: 5000,
        });
      }
      this.setState((state) => ({
        messages: updateLocalDeliveryStatus(
          state.messages,
          message.clientId,
          DELIVERY_STATUS.failed
        ),
      }));
    }
  };

  retryTextMessage = (message) => {
    this.setState(
      (state) => ({
        messages: updateLocalDeliveryStatus(
          state.messages,
          message.clientId,
          DELIVERY_STATUS.sending
        ),
      }),
      () => this.deliverTextMessage(message)
    );
  };

  editFailedMessage = (message) => {
    this.setState(
      (state) => {
        const textboxText = state.textboxText
          ? `${message.data.text}\n${state.textboxText}`
          : message.data.text;
        this.persistDraft(textboxText);
        return {
          messages: removeLocalMessage(state.messages, message.clientId),
          textboxText,
        };
      },
      () => {
        this.resizeComposer();
        this.textareaRef.current?.focus();
      }
    );
  };

  receiveMessage = (incomingMessage) => {
    if (!this.hasMounted || this.deletedMessageIds.has(incomingMessage.id))
      return;
    const shouldFollow = this.isNearBottom() || incomingMessage.own;
    this.setState(
      (state) => {
        const isKnown = state.messages.some((message) =>
          messagesMatch(message, incomingMessage)
        );
        return {
          messages: reconcileIncomingMessage(state.messages, incomingMessage),
          hasUnseenMessages:
            state.hasUnseenMessages || (!shouldFollow && !isKnown),
        };
      },
      () => shouldFollow && this.scrollToBottom()
    );
  };

  isNearBottom = () => {
    const main = this.mainRef.current;
    if (!main) return true;
    return main.scrollHeight - main.scrollTop - main.clientHeight < 120;
  };

  handleMainScroll = () => {
    if (this.state.hasUnseenMessages && this.isNearBottom()) {
      this.setState({ hasUnseenMessages: false });
    }
  };

  scrollToBottom = (behavior = "smooth") => {
    const main = this.mainRef.current;
    if (!main) return;
    window.requestAnimationFrame(() => {
      main.scrollTo({ top: main.scrollHeight, behavior });
      if (this.state.hasUnseenMessages)
        this.setState({ hasUnseenMessages: false });
    });
  };

  async loadSessionHistory({ silent = false } = {}) {
    const shouldFollow = !this.state.historyLoaded || this.isNearBottom();
    const messagesAtRequest = this.state.messages;
    try {
      const records = await ApiClient.listMessages(
        this.vault.roomId,
        this.vault.token
      );
      const history = await Promise.all(
        records.map((record) => this.vault.openRecord(record))
      );
      if (!this.hasMounted) return;
      this.setState(
        (state) => {
          // Deletions can arrive while this history request is in flight.
          const retained = history.filter(
            (message) => !this.deletedMessageIds.has(message.id)
          );
          const hasNewMessages = retained.some(
            (historyMessage) =>
              !state.messages.some((message) =>
                messagesMatch(message, historyMessage)
              )
          );
          return {
            messages: reconcileMessageHistory(
              state.messages,
              retained,
              messagesAtRequest
            ),
            historyLoaded: true,
            hasUnseenMessages:
              state.hasUnseenMessages || (!shouldFollow && hasNewMessages),
          };
        },
        () => shouldFollow && this.scrollToBottom(silent ? "smooth" : "auto")
      );
    } catch (error) {
      if (!this.hasMounted || this.handleRequestError(error)) return;
      console.error("session history failed to load", error);
      this.setState({ historyLoaded: true });
      if (!silent) {
        toast("Could not load earlier session activity.", { tone: "error" });
      }
    }
  }

  addDragDropListener = () => {
    const hasFiles = (event) =>
      Array.from(event.dataTransfer?.types || []).includes("Files");

    const dragenterListener = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      this.dragDepth += 1;
      this.setState({ isDraggingFiles: true });
    };
    const dragoverListener = (event) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const dragleaveListener = (event) => {
      if (this.dragDepth === 0) return;
      event.preventDefault();
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) this.setState({ isDraggingFiles: false });
    };
    const dropListener = (event) => {
      if (!hasFiles(event) && this.dragDepth === 0) return;
      event.preventDefault();
      this.dragDepth = 0;
      this.setState({ isDraggingFiles: false });
      if (event.dataTransfer.files.length) {
        this.uploadFiles(event.dataTransfer.files);
      }
    };

    document.addEventListener("dragenter", dragenterListener);
    document.addEventListener("dragover", dragoverListener);
    document.addEventListener("dragleave", dragleaveListener);
    document.addEventListener("drop", dropListener);
    this.removeDragDropListener = () => {
      document.removeEventListener("dragenter", dragenterListener);
      document.removeEventListener("dragover", dragoverListener);
      document.removeEventListener("dragleave", dragleaveListener);
      document.removeEventListener("drop", dropListener);
    };
  };

  renderMessages() {
    const { messages, deletingMessageIds } = this.state;
    return (
      <div className="session-message-list">
        <p className="session-encryption-note">
          <IonIcon icon={shieldCheckmarkOutline} aria-hidden="true" />{" "}
          End-to-end encrypted. Only devices with the session password can read
          these messages and files.
        </p>
        {layoutMessages(messages).map((item) =>
          item.type === "day" ? (
            <div
              className="message-day-divider"
              role="separator"
              key={item.key}
            >
              <span>{item.label}</span>
            </div>
          ) : (
            <Message
              message={item.message}
              key={item.message.clientId || item.message.id}
              groupStart={item.groupStart}
              groupEnd={item.groupEnd}
              vault={this.vault}
              onRetry={this.retryTextMessage}
              onEdit={this.editFailedMessage}
              onDelete={this.deleteMessage}
              deleting={deletingMessageIds.includes(item.message.id)}
            />
          )
        )}
      </div>
    );
  }

  render() {
    const { sessionId } = this;
    const {
      connectionStatus,
      hasUnseenMessages,
      historyLoaded,
      messages,
      serverConfig,
      uploads,
    } = this.state;
    const retentionDays = serverConfig
      ? Math.round((serverConfig.retention.ttl / 86400) * 10) / 10
      : null;
    const sendingCount = messages.filter(
      (message) => message.deliveryStatus === DELIVERY_STATUS.sending
    ).length;
    const failedCount = messages.filter(
      (message) => message.deliveryStatus === DELIVERY_STATUS.failed
    ).length;
    const uploadSummary = summarizeUploadQueue(uploads);
    const uploadsBusy = Boolean(
      uploadSummary.queuedCount || uploadSummary.activeCount
    );

    return (
      <div className="session-shell grid-backdrop">
        <div ref={this.filePickerHostRef} aria-hidden="true" />

        <header className="session-header">
          <div className="session-header-inner">
            <Brand className="session-brand" />

            <div className="session-identity">
              <div className="session-identity-label">
                <span className={`connection-state ${connectionStatus}`}>
                  <span aria-hidden="true" />
                  {connectionStatus === "connected"
                    ? "Live"
                    : connectionStatus === "offline"
                    ? "Reconnecting"
                    : "Connecting"}
                </span>
                <span className="e2ee-badge">
                  <IonIcon icon={lockClosedOutline} aria-hidden="true" />
                  End-to-end encrypted
                </span>
              </div>
              <h1 className="session-id">
                <button
                  type="button"
                  onClick={this.copySessionLink}
                  title="Copy session link"
                >
                  <span>{sessionId}</span>
                  <IonIcon icon={copyOutline} aria-hidden="true" />
                </button>
              </h1>
            </div>

            <nav className="session-actions" aria-label="Session actions">
              <button
                type="button"
                className="button is-primary is-small"
                onClick={this.shareSession}
                aria-label="Share session"
                title="Share session"
              >
                <IonIcon icon={shareSocialOutline} aria-hidden="true" />
                <span>Share</span>
              </button>
              <button
                type="button"
                className="button is-small"
                onClick={this.showApiAccess}
                aria-label="Command line and MCP access"
                title="Command line and MCP access"
              >
                <IonIcon icon={terminalOutline} aria-hidden="true" />
                <span>API</span>
              </button>
              <button
                type="button"
                className="button is-small"
                onClick={this.lockSession}
                aria-label="Lock session on this device"
                title="Lock session on this device"
              >
                <IonIcon icon={lockClosedOutline} aria-hidden="true" />
                <span>Lock</span>
              </button>
            </nav>
          </div>
        </header>

        {this.state.unfinished.length > 0 && uploads.length === 0 && (
          <div className="resume-banner" role="status">
            <IonIcon icon={refreshOutline} aria-hidden="true" />
            <span>
              <strong>
                {this.state.unfinished.length === 1
                  ? `“${this.state.unfinished[0].name}” (${formatBytes(
                      this.state.unfinished[0].size
                    )}) didn’t finish uploading.`
                  : `${this.state.unfinished.length} uploads didn’t finish.`}
              </strong>{" "}
              Pick the same file again to continue where it stopped.
            </span>
            <button
              type="button"
              className="button is-small"
              onClick={this.sendFile}
            >
              Choose file
            </button>
          </div>
        )}

        <UploadProgress
          uploads={uploads}
          onDismiss={this.dismissUploadQueue}
          onRemove={this.removeQueuedUpload}
          onRetry={this.retryUpload}
        />

        <main
          className="session-main"
          ref={this.mainRef}
          onScroll={this.handleMainScroll}
        >
          <div className="session-content">
            {!historyLoaded ? (
              <div className="session-loading" role="status">
                <span className="spinner" aria-hidden="true" />
                Decrypting session…
              </div>
            ) : messages.length ? (
              this.renderMessages()
            ) : (
              <div className="session-empty-state">
                <div className="empty-dropzone">
                  <div className="empty-state-icon" aria-hidden="true">
                    <IonIcon icon={cloudUploadOutline} />
                  </div>
                  <h2>Send the first file</h2>
                  <p>
                    Drop files anywhere on this page, paste an image, or write a
                    note below.
                  </p>
                  <div className="empty-state-actions">
                    <button
                      type="button"
                      className="button is-primary"
                      onClick={this.sendFile}
                    >
                      <IonIcon icon={attachOutline} aria-hidden="true" />
                      Choose files
                    </button>
                    <button
                      type="button"
                      className="button"
                      onClick={this.shareSession}
                    >
                      <IonIcon icon={qrCodeOutline} aria-hidden="true" />
                      Open on another device
                    </button>
                  </div>
                </div>
                <ul className="empty-state-facts">
                  <li>
                    <IonIcon icon={lockClosedOutline} aria-hidden="true" />
                    <span>
                      <strong>Encrypted here</strong>
                      Before anything is uploaded
                    </span>
                  </li>
                  <li>
                    <IonIcon icon={keyOutline} aria-hidden="true" />
                    <span>
                      <strong>Password to read</strong>
                      The link alone isn’t enough
                    </span>
                  </li>
                  {retentionDays !== null && (
                    <li>
                      <IonIcon icon={timeOutline} aria-hidden="true" />
                      <span>
                        <strong>
                          Gone after {retentionDays}{" "}
                          {retentionDays === 1 ? "day" : "days"}
                        </strong>
                        Or delete items any time
                      </span>
                    </li>
                  )}
                </ul>
              </div>
            )}
          </div>
        </main>

        <footer className="session-footer">
          {hasUnseenMessages && (
            <button
              type="button"
              className="jump-to-latest"
              onClick={() => this.scrollToBottom()}
            >
              <IonIcon icon={arrowDownOutline} aria-hidden="true" />
              New activity
            </button>
          )}
          <div className="session-footer-inner">
            <div className="session-composer">
              <button
                type="button"
                className="composer-attach"
                onClick={this.sendFile}
                aria-label="Upload files"
                title="Upload files"
              >
                <IonIcon icon={attachOutline} />
              </button>
              <textarea
                ref={this.textareaRef}
                rows="1"
                value={this.state.textboxText}
                placeholder="Write a message…"
                aria-label="Message"
                onPaste={this.handlePaste}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey)
                  ) {
                    event.preventDefault();
                    this.sendTextMessage();
                  }
                }}
                onChange={this.handleTextChange}
              />
              <button
                type="button"
                className="composer-send"
                onClick={this.sendTextMessage}
                disabled={!this.state.textboxText.trim()}
                aria-label="Send message"
                title="Send message"
              >
                <IonIcon icon={sendOutline} />
              </button>
            </div>

            <div className="composer-details">
              <div className="composer-hints">
                <span>
                  <IonIcon icon={lockClosedOutline} aria-hidden="true" />
                  Encrypted on this device
                </span>
                <span className="keyboard-hint">
                  <kbd>{SEND_MODIFIER}</kbd>
                  <kbd>Enter</kbd> to send
                </span>
                {(sendingCount > 0 || failedCount > 0) && (
                  <span
                    className={`composer-delivery-summary ${
                      failedCount ? "failed" : "sending"
                    }`}
                    role="status"
                  >
                    <span aria-hidden="true" />
                    {failedCount
                      ? `${failedCount} ${
                          failedCount === 1 ? "message needs" : "messages need"
                        } attention`
                      : `Sending ${sendingCount} ${
                          sendingCount === 1 ? "message" : "messages"
                        }`}
                  </span>
                )}
              </div>

              {serverConfig && (
                <div className="retention-summary">
                  <span>
                    Keeps the latest {serverConfig.retention.maxMessages} items
                    for {retentionDays} {retentionDays === 1 ? "day" : "days"}
                  </span>
                  <button
                    type="button"
                    onClick={() => this.clearSession()}
                    disabled={sendingCount > 0 || uploadsBusy}
                    title={
                      sendingCount
                        ? "Wait for messages to finish sending"
                        : uploadsBusy
                        ? "Wait for uploads to finish"
                        : "Clear this session"
                    }
                  >
                    <IonIcon icon={trashOutline} aria-hidden="true" />
                    Clear session
                  </button>
                </div>
              )}
            </div>
          </div>
        </footer>

        {this.state.isDraggingFiles && (
          <div className="drop-overlay" aria-hidden="true">
            <div>
              <IonIcon icon={cloudUploadOutline} />
              <strong>Drop to encrypt and send</strong>
              <span>Files are encrypted on this device before upload</span>
            </div>
          </div>
        )}
      </div>
    );
  }
}

export default Session;
