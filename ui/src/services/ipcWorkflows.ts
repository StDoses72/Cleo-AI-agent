import type { ProductivityModelCatalog, RuntimeModelOption } from "../types";
import type { WorkflowClient, WorkflowDefinition, WorkflowHarness, WorkflowLibrary, WorkflowNodeFields, WorkflowPermission, WorkflowRole } from "../workflow-types";

type Request = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** What the backend says of a harness: what a node on it can be held to. Its models are read apart. */
interface HarnessView {
  id: string;
  readOnly: boolean;
  tools: boolean;
  permissions: WorkflowPermission[];
}

type ModelRead = { models: RuntimeModelOption[]; reason: string | null };

/** How long a harness's model list is reused: reading one starts the harness. */
const MODELS_FRESH_MS = 5 * 60_000;

/** Purpose: The workflow library over the desktop protocol. A workflow is run by sending
 * `/workflow` in a conversation, so nothing here starts one. */
export class IpcWorkflowClient implements WorkflowClient {
  /** `known` is set once the read settles, so a caller that does not wait can still use it. */
  private readonly models = new Map<string, { at: number; read: Promise<ModelRead>; known?: ModelRead }>();

  constructor(private readonly request: Request) {}

  fromSwarm(threadId: string, swarmId: string): Promise<WorkflowDefinition> {
    return this.request("workflow_from_swarm", { thread_id: threadId, swarm_id: swarmId });
  }

  examples(projectId: string): ReturnType<WorkflowClient["examples"]> {
    return this.request("get_workflow_examples", { project_id_value: projectId });
  }

  lessons(): ReturnType<WorkflowClient["lessons"]> {
    return this.request("get_workflow_lessons");
  }

  remember(runId: string, nodeId: string, text: string): ReturnType<WorkflowClient["remember"]> {
    return this.request("save_workflow_lesson", { run_id: runId, node_id: nodeId, text });
  }

  forget(id: string): Promise<void> {
    return this.request("forget_workflow_lesson", { lesson_id: id });
  }

  planFork(runId: string, nodeId: string): ReturnType<WorkflowClient["planFork"]> {
    return this.request("plan_workflow_fork", { run_id: runId, node_id: nodeId });
  }

  /** A harness's models, or why they could not be read (signed out, not installed). */
  private modelsOf(harness: string) {
    const cached = this.models.get(harness);
    if (cached && Date.now() - cached.at < MODELS_FRESH_MS) return cached.read;
    const entry: { at: number; read: Promise<ModelRead>; known?: ModelRead } = { at: Date.now(), read: Promise.resolve({ models: [], reason: null }) };
    entry.read = this.request<ProductivityModelCatalog>("get_productivity_models", { provider: harness })
      .then((catalog) => ({ models: catalog.models, reason: null }),
        (error: unknown) => {
          // A failed read is tried again the next time it is needed.
          if (this.models.get(harness) === entry) this.models.delete(harness);
          return { models: [], reason: error instanceof Error ? error.message : String(error) };
        })
      .then((read) => { entry.known = read; return read; });
    this.models.set(harness, entry);
    return entry.read;
  }

  /** What is known of a harness now. An earlier read stands in while a fresh one is under way. */
  private harnessView(harness: HarnessView, read: ModelRead | undefined): WorkflowHarness {
    return { ...harness, label: harness.id, models: read?.models ?? [],
      available: !read?.reason, reason: read?.reason ?? null, ...(read ? {} : { pending: true }) };
  }

  /** With `models`, every harness's models are read first: the canvas needs them to offer and to
   * check a node's choices. Without, the answer is immediate and holds only models already read:
   * a harness not read yet is marked `pending`. `onProgress` is told as each harness's models arrive. */
  async library(options: { models?: boolean; onProgress?: (library: WorkflowLibrary) => void } = {}): Promise<WorkflowLibrary> {
    const view = await this.request<{ workflows: WorkflowDefinition[]; roles: WorkflowRole[]; harnesses: HarnessView[] }>("get_workflow_library");
    const last = new Map<string, ModelRead>();
    for (const harness of view.harnesses) {
      const known = this.models.get(harness.id)?.known;
      if (known) last.set(harness.id, known);
    }
    const compose = (): WorkflowLibrary => ({ workflows: view.workflows, roles: view.roles,
      harnesses: view.harnesses.map((harness) => this.harnessView(harness, last.get(harness.id))) });
    if (!options.models) return compose();
    await Promise.all(view.harnesses.map(async (harness) => {
      const read = await this.modelsOf(harness.id);
      const changed = last.get(harness.id) !== read;
      last.set(harness.id, read);
      if (changed) options.onProgress?.(compose());
    }));
    return compose();
  }

  save(definition: WorkflowDefinition): Promise<WorkflowDefinition> {
    return this.request("save_workflow", { definition });
  }

  async remove(workflowId: string): Promise<void> {
    await this.request("remove_workflow", { workflow_id: workflowId });
  }

  draftNode(intent: string, definition: WorkflowDefinition, nodeId: string): Promise<Partial<WorkflowNodeFields>> {
    return this.request("draft_workflow_node", { intent, definition, node_id: nodeId });
  }

  saveRole(fields: WorkflowNodeFields): Promise<WorkflowRole> {
    return this.request("save_workflow_role", { fields });
  }

  async removeRole(roleId: string): Promise<void> {
    await this.request("remove_workflow_role", { role_id: roleId });
  }
}
