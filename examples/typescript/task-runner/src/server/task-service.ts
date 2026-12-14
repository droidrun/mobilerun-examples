import {
  deviceSummarySchema,
  isTerminalStatus,
  type CancelTaskResponse,
  type DeviceSummary,
  type RunTaskRequest,
  type RunTaskResponse,
  type TaskStatus,
  type TaskView,
} from '@/shared/contracts';
import type {
  RunSessionStore,
  RunBinding,
} from './run-session-store';

type TaskRecord = {
  id?: string;
  deviceId?: string;
  status?: TaskStatus;
  succeeded?: boolean | null;
  steps?: number | null;
  output?: Record<string, unknown> | null;
  finishedAt?: string | null;
};

type DeviceRecord = {
  id?: string;
  name?: string;
  state?: string;
  type?: string;
  streamUrl?: string | null;
};

type RunResult = {
  id: string;
  status: TaskStatus;
};

export interface TaskServiceDeps {
  runTask: (input: RunTaskRequest) => Promise<RunResult>;
  listDevices: () => Promise<Array<DeviceRecord>>;
  retrieveTask: (taskId: string) => Promise<{ task: TaskRecord }>;
  retrieveDevice: (deviceId: string) => Promise<DeviceRecord>;
  mintStreamKey: (deviceId: string) => Promise<{ key: string }>;
  stopTask: (taskId: string) => Promise<CancelTaskResponse>;
}

export type TaskService = {
  start: (input: RunTaskRequest) => Promise<RunTaskResponse>;
  listDevices: () => Promise<Array<DeviceSummary>>;
  retrieve: (taskId: string) => Promise<TaskView>;
  mintStreamKey: (taskId: string) => Promise<{ key: string }>;
  cancel: (taskId: string) => Promise<CancelTaskResponse>;
};

function streamUnavailable(): Error {
  return Object.assign(new Error('Start a new local run to view its stream.'), {
    status: 409,
  });
}

export function createTaskService(
  deps: TaskServiceDeps,
  sessions: RunSessionStore,
): TaskService {
  const warnedDeviceIds = new Set<string>();
  const resolveUrl = async (deviceId: string): Promise<string | undefined> => {
    try {
      return (await deps.retrieveDevice(deviceId)).streamUrl || undefined;
    } catch {
      return undefined;
    }
  };

  const isCurrent = (taskId: string, binding: RunBinding): boolean =>
    sessions.get(taskId)?.bindingId === binding.bindingId;

  const attachStreamUrl = async (taskId: string, binding: RunBinding): Promise<RunBinding> => {
    const streamUrl = await resolveUrl(binding.deviceId);
    if (streamUrl && isCurrent(taskId, binding)) {
      binding = { ...binding, streamUrl };
      sessions.set(taskId, binding);
    }
    return binding;
  };

  const currentBinding = (taskId: string, task: TaskRecord): RunBinding | undefined => {
    const binding = sessions.get(taskId);
    if (binding && (isTerminalStatus(task.status ?? 'created') || task.deviceId !== binding.deviceId)) {
      sessions.delete(taskId);
      return undefined;
    }
    return binding;
  };

  const liveBinding = async (taskId: string): Promise<RunBinding> => {
    const binding = sessions.get(taskId);
    if (!binding) throw streamUnavailable();
    const { task } = await deps.retrieveTask(taskId);
    if (!isCurrent(taskId, binding)) throw streamUnavailable();
    if (!currentBinding(taskId, task)) throw streamUnavailable();
    return binding;
  };

  return {
    async start(input) {
      const result = await deps.runTask(input);
      if (isTerminalStatus(result.status)) {
        return { id: result.id, status: result.status };
      }
      let binding: RunBinding = { bindingId: crypto.randomUUID(), deviceId: input.deviceId };
      sessions.set(result.id, binding);
      binding = await attachStreamUrl(result.id, binding);

      return {
        id: result.id,
        status: result.status,
        ...(isCurrent(result.id, binding) && binding.streamUrl ? { streamUrl: binding.streamUrl } : {}),
      };
    },

    async listDevices() {
      const devices = await deps.listDevices();
      return devices.flatMap((device) => {
        const parsed = deviceSummarySchema.safeParse(device);
        if (parsed.success) return [parsed.data];
        const deviceId = device.id ?? '<missing>';
        if (!warnedDeviceIds.has(deviceId)) {
          warnedDeviceIds.add(deviceId);
          console.warn('Skipping invalid device', {
            deviceId,
            paths: parsed.error.issues.map((issue) => issue.path.join('.')),
          });
        }
        return [];
      });
    },

    async retrieve(taskId) {
      const { task } = await deps.retrieveTask(taskId);
      const status = task.status ?? 'created';

      let binding = currentBinding(taskId, task);
      if (binding && !binding.streamUrl) {
        binding = await attachStreamUrl(taskId, binding);
      }

      return {
        id: task.id ?? taskId,
        status,
        succeeded: task.succeeded ?? null,
        steps: task.steps ?? null,
        output: task.output ?? null,
        finishedAt: task.finishedAt ?? null,
        ...(binding && isCurrent(taskId, binding) && binding.streamUrl
          ? { streamUrl: binding.streamUrl }
          : {}),
      };
    },

    async mintStreamKey(taskId) {
      const binding = await liveBinding(taskId);
      const result = await deps.mintStreamKey(binding.deviceId);
      if ((await liveBinding(taskId)).bindingId !== binding.bindingId || !result.key.trim()) {
        throw streamUnavailable();
      }
      return { key: result.key };
    },

    async cancel(taskId) {
      const binding = sessions.get(taskId);
      sessions.delete(taskId);
      try {
        return await deps.stopTask(taskId);
      } catch (error) {
        if (binding && !sessions.get(taskId)) sessions.set(taskId, binding);
        throw error;
      }
    },
  };
}
