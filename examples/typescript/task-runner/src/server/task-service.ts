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
): TaskService {
  const warnedDeviceIds = new Set<string>();
  const resolveUrl = async (deviceId: string): Promise<string | undefined> => {
    try {
      return (await deps.retrieveDevice(deviceId)).streamUrl || undefined;
    } catch {
      return undefined;
    }
  };

  return {
    async start(input) {
      const result = await deps.runTask(input);
      if (isTerminalStatus(result.status)) {
        return { id: result.id, status: result.status };
      }
      const streamUrl = await resolveUrl(input.deviceId);
      return {
        id: result.id,
        status: result.status,
        ...(streamUrl ? { streamUrl } : {}),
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

      const streamUrl = !isTerminalStatus(status) && task.deviceId
        ? await resolveUrl(task.deviceId)
        : undefined;

      return {
        id: task.id ?? taskId,
        status,
        succeeded: task.succeeded ?? null,
        steps: task.steps ?? null,
        output: task.output ?? null,
        finishedAt: task.finishedAt ?? null,
        ...(streamUrl ? { streamUrl } : {}),
      };
    },

    async mintStreamKey(taskId) {
      const { task } = await deps.retrieveTask(taskId);
      if (isTerminalStatus(task.status ?? 'created') || !task.deviceId) {
        throw streamUnavailable();
      }
      const result = await deps.mintStreamKey(task.deviceId);
      if (!result.key.trim()) throw streamUnavailable();
      return { key: result.key };
    },

    async cancel(taskId) {
      return deps.stopTask(taskId);
    },
  };
}
