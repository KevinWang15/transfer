import React from "react";
import { IonIcon } from "@ionic/react";
import { copyOutline } from "ionicons/icons/index.js";

import { API_BASE } from "../apiclient/apiClient.js";
import { copyText } from "../utils/clipboard.js";
import { toast } from "../utils/feedback.js";
import "./ApiAccess.scss";

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function Snippet({ label, code }) {
  const copy = async () => {
    try {
      await copyText(code);
      toast(`${label} copied.`, { tone: "success" });
    } catch {
      toast("Could not copy.", { tone: "error" });
    }
  };
  return (
    <button type="button" className="api-snippet" onClick={copy}>
      <span>
        {label}
        <IonIcon icon={copyOutline} aria-hidden="true" />
      </span>
      <code>{code}</code>
    </button>
  );
}

// Command-line and MCP instructions for one session. The password is never
// filled in here: the app doesn't have it, and copied commands shouldn't
// carry it. They read it from a shell variable instead.
export default function ApiAccess({ sessionId }) {
  const base = API_BASE.replace(/\/$/, "");
  const sessionPath = encodeURIComponent(sessionId);
  const credentials = '-u "$TRANSFER_SESSION:$TRANSFER_PASSWORD"';
  const commands = [
    {
      label: "Set up this shell",
      code: `export TRANSFER_SESSION=${shellQuote(
        sessionId
      )}\nread -rs -p "Session password: " TRANSFER_PASSWORD; echo; export TRANSFER_PASSWORD`,
    },
    {
      label: "Send text",
      code: `curl ${credentials} -F "text=Hello from the command line" ${base}/text`,
    },
    {
      label: "Upload a file",
      code: `curl ${credentials} -F "file=@./report.pdf" ${base}/file`,
    },
    {
      label:
        "Upload a very large file, resumably (scripts/upload-resumable.sh)",
      code: `TRANSFER_URL=${base} upload-resumable.sh ./disk-image.iso`,
    },
    {
      label: "Read history",
      code: `curl ${credentials} ${base}/sessions/${sessionPath}/history`,
    },
    {
      label: "Download a file (file ID from history)",
      code: `curl ${credentials} -OJ -C - ${base}/attachments/FILE_ID`,
    },
    {
      label: "Delete a message (message ID from history)",
      code: `curl ${credentials} -X DELETE ${base}/sessions/${sessionPath}/messages/MESSAGE_ID`,
    },
  ];
  const mcpConfig = JSON.stringify(
    {
      mcpServers: {
        transfer: {
          url: `${base}/mcp`,
          headers: { Authorization: "Basic BASE64_CREDENTIALS" },
        },
      },
    },
    null,
    2
  );

  return (
    <div className="api-access">
      <p>
        Scripts and AI agents use this session with its password, sent as HTTP
        Basic credentials over HTTPS. The server uses the password only for that
        request and never stores or logs it. Select a command to copy it.
      </p>
      {commands.map((command) => (
        <Snippet key={command.label} {...command} />
      ))}
      <h3>MCP</h3>
      <p>
        Add the server to your MCP client. Replace BASE64_CREDENTIALS with the
        output of the command below; keep the credentials in the client's
        configuration, never in a prompt.
      </p>
      <Snippet
        label="Encode the credentials"
        code={`printf '%s' "$TRANSFER_SESSION:$TRANSFER_PASSWORD" | base64 | tr -d '\\n'`}
      />
      <Snippet label="MCP configuration" code={mcpConfig} />
    </div>
  );
}
