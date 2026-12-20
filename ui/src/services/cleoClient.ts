import type { CleoClient } from "../types";
import { IpcCleoClient } from "./ipcCleoClient";
import { MockCleoClient } from "./mockCleoClient";

export type { ArchivedItem, ArchivedItems, CleoClient } from "../types";

export const cleoClient: CleoClient = window.cleoDesktop
  ? new IpcCleoClient()
  : new MockCleoClient();
