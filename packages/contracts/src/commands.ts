export interface JsonSchemaProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  description?: string;
  enum?: readonly (string | number)[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface ToolCommand<TArgs = Record<string, unknown>, TResult = unknown> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly readOnly?: boolean;
  readonly agent?: boolean;
  readonly inputSchema: JsonSchemaProperty;
  run(args?: TArgs): TResult | Promise<TResult>;
}

export interface ToolCommandRegistry {
  readonly toolId: string;
  list(): readonly Omit<ToolCommand, 'run'>[];
  run<TResult = unknown>(name: string, args?: Record<string, unknown>): Promise<TResult>;
}

export function createCommandRegistry(toolId: string, commands: readonly ToolCommand[]): ToolCommandRegistry {
  const byName = new Map(commands.map(cmd => [cmd.name, cmd]));

  return {
    toolId,
    list() {
      return commands.map(({ run: _run, ...meta }) => meta);
    },
    async run<TResult = unknown>(name: string, args: Record<string, unknown> = {}): Promise<TResult> {
      const command = byName.get(name);
      if (!command) {
        throw new Error(`Unknown command "${name}" on tool "${toolId}". Available: ${[...byName.keys()].join(', ')}`);
      }
      return (await command.run(args)) as TResult;
    }
  };
}
