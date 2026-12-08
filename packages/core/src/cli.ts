import { Command, CommanderError, Option } from "commander";
import { AppArguments } from "./app-arguments.js";
import { canPrompt } from "./auth.js";
import { runJsonRpc } from "./json-rpc.js";
import { writeResult } from "./output.js";
import { failedCommandOutput, waitForOutput, writeOutput } from "./output-write.js";
import { consumeStreamResult, isStreamResult } from "./stream-result.js";
import {
  resolvePermissionCategories,
  validateCommandPermissions,
  validatePermissionsDisabled,
  createPermissionCommand,
} from "./permissions.js";
import { ProfileStore } from "./profile-store.js";
import { createProfileCommands } from "./profile-commands.js";
import { CommandGate } from "./command-gate.js";
import { globalFlagRequested, validateArgv } from "./argv.js";
import { visitResources } from "./resources.js";
import { PlatformSecretStore, ProfileSecrets } from "./secret-store.js";
import { nextCommands, type HumanView } from "./view.js";
import {
  CliError,
  conciseCause,
  diagnosticCause,
  diagnosticText,
  machineError,
  rememberSecret,
  withDiagnostics,
} from "./errors.js";
import type {
  CliApplication,
  CliInvocation,
  CliIo,
  CliDefinition,
  CommandContext,
  CommandDefinition,
  CommandInput,
  PermissionCategory,
  OptionDefinition,
  Profile,
  ProfileStoreContract,
  SecretStore,
} from "./types.js";

interface ExecutionOptions {
  render: boolean;
  signal: AbortSignal;
  /** The caller's own signal: its abort is an interrupt, unlike closing the application. */
  interrupt?: AbortSignal;
  io: CliIo;
  cwd: string;
  environment: Readonly<NodeJS.ProcessEnv>;
  classification?: { route: "local" | "owner" };
  /** Only ordinary rendered JSON sequences put failed-result metadata on stderr. */
  streamedJson?: boolean;
  /** A failed outcome could not reach stdout; retain its result in the diagnostic envelope. */
  failedResultOutput?: boolean;
}

interface GlobalOptions {
  json?: boolean;
  verbose?: boolean;
  profile?: string;
}

function declaredOption(specification: OptionDefinition): Option {
  const requiredHint =
    specification.required && specification.defaultValue === undefined
      ? " (required)"
      : "";
  const option = new Option(
    specification.flags,
    specification.description + requiredHint,
  );
  if (specification.required) option.makeOptionMandatory();
  if (specification.defaultValue !== undefined)
    option.default(specification.defaultValue);
  if (specification.parse) option.argParser(specification.parse);
  return option;
}

/**
 * After an interrupt every failure exits 130; a typed one keeps its code, message and data, so a
 * download error still says whether private data was left behind.
 */
function afterInterrupt(error: unknown, interrupt: AbortSignal | undefined): unknown {
  if (interrupt?.aborted !== true || (error instanceof CliError && error.exitCode === 130)) {
    return error;
  }
  if (!(error instanceof CliError)) {
    return new CliError("Interrupted.", { code: "interrupted", exitCode: 130, cause: error });
  }
  return new CliError(error.message, {
    code: error.code, exitCode: 130, next: error.next, cause: error.cause,
    ...(error.result === undefined ? {} : { result: error.result }),
  });
}

/** Parser errors show one usage line instead of a command's complete help. */
function shortUsage(command: Command, path: string): string {
  return `Usage: ${path} ${command.usage()}\nRun '${path} --help' for details.`;
}

/** Recover a misplaced leaf only when the installed subtree gives it one meaning. */
function usageTemplate(command: Command, code: string, help: boolean): string[] | undefined {
  let leaf = command;
  const missingOption = code === "commander.missingMandatoryOptionValue";
  if (missingOption) {
    // Commander reports a missing inherited option on its declaring group.
    while (true) {
      const child = leaf.commands.find(candidate => candidate.name() === leaf.args[0]);
      if (!child) break;
      leaf = child;
    }
  } else if (code !== "commander.unknownCommand" && code !== "commander.unknownOption") return;

  const word = leaf.args[0];
  if (word && !word.startsWith("-") && leaf.commands.length) {
    const matches: Command[] = [];
    const visit = (child: Command): void => {
      if (child.commands.length) child.commands.forEach(visit);
      else if (child.name() === word) matches.push(child);
    };
    leaf.commands.forEach(visit);
    if (matches.length !== 1) return;
    leaf = matches[0]!;
  } else if (!missingOption) return;

  const path: Command[] = [];
  for (let node = leaf; node.parent; node = node.parent) path.unshift(node);
  let helpFlag: string | undefined;
  if (help) {
    // A service option can consume a help spelling. Show the closest accessible help.
    while (true) {
      helpFlag = ["--help", "-h"].find(flag => !path.some(node =>
        node.options.some(option => option.long === flag || option.short === flag)));
      if (helpFlag) break;
      path.pop();
    }
  }
  const argv = path.map(node => node.name());
  if (helpFlag) {
    argv.push(helpFlag);
  } else {
    argv.push(...leaf.registeredArguments.filter(arg => arg.required).map(arg => arg.name().toUpperCase()));
    for (const node of path.reverse()) {
      for (const option of node.options) {
        if (!option.mandatory || option.defaultValue !== undefined) continue;
        argv.push((option.long ?? option.short)!);
        if (option.required) argv.push(option.name().toUpperCase().replaceAll("-", "_"));
      }
    }
  }
  const profile = leaf.optsWithGlobals().profile;
  if (typeof profile === "string") argv.push("--profile", profile);
  return argv;
}

function addExamples(command: Command, cliName: string, examples?: readonly string[]): void {
  if (!examples?.length) return;
  const lines = examples.map((example) => `  ${cliName} ${example}`).join("\n");
  command.addHelpText("after", `\nExamples:\n${lines}\n`);
}

/** Groups keep an action so a bare group shows help; a stray word is still an unknown command. */
function rejectUnknownSubcommand(group: Command): void {
  const unknown = group.args[0];
  if (unknown === undefined) return;
  // Commander's own report adds its "(Did you mean ...?)" suggestion.
  const report = (group as Command & { unknownCommand?: () => never }).unknownCommand;
  if (typeof report === "function") report.call(group);
  group.error(`error: unknown command '${unknown}'`, { code: "commander.unknownCommand" });
}

function commandParts(syntax: string): { name: string; arguments: string[] } {
  const [name, ...arguments_] = syntax.trim().split(/\s+/);
  if (!name) {
    throw new Error("A command name cannot be empty.");
  }
  return { name, arguments: arguments_ };
}

export function createCli(definition: CliDefinition): CliApplication {
  const rpcModeError = new CliError(
    "The --json-rpc transport must be started without a CLI command.",
    { code: "usage.jsonRpc", exitCode: 2 },
  );
  const defaultIo: CliIo = {
    input: definition.runtime?.input ?? process.stdin,
    output: definition.runtime?.output ?? process.stdout,
    error: definition.runtime?.error ?? process.stderr,
  };
  const gate = new CommandGate(definition.concurrency);
  const resources = [...new Set(definition.resources ?? [])];
  const lifetime = new AbortController();
  const active = new Set<Promise<unknown>>();
  let disposal: Promise<void> | undefined;
  const track = <T>(operation: () => Promise<T>): Promise<T> => {
    if (disposal || lifetime.signal.aborted)
      return Promise.reject(new Error("CLI application is disposed."));
    const work = Promise.resolve().then(operation);
    active.add(work);
    void work.then(
      () => active.delete(work),
      () => active.delete(work),
    );
    return work;
  };
  const fetchImplementation = definition.runtime?.fetch ?? globalThis.fetch;
  const applicationId = definition.applicationId ?? definition.name;
  const profileDefinition = definition.profile ?? {};
  const appArguments =
    definition.runtime?.appArguments ??
    new AppArguments({
      AppName: applicationId,
      ...(definition.version === undefined
        ? {}
        : { Version: definition.version }),
      Profile: profileDefinition.defaultName ?? "default",
    });
  if (appArguments.AppName !== applicationId) {
    throw new Error(
      `Cli applicationId '${applicationId}' does not match AppArguments.AppName '${appArguments.AppName}'.`,
    );
  }
  const validateHandlers = (items: readonly CommandDefinition[], builtin = false): void => {
    for (const item of items) {
      if (builtin && item.additionalPermissions)
        throw new Error("Additional permissions require a service command.");
      if (item.runLocal && (item.run || item.permission || item.additionalPermissions))
        throw new Error(`Local command '${item.name}' cannot declare a profile handler or permission.`);
      validateHandlers(item.children ?? [], builtin);
    }
  };
  validateHandlers(definition.commands);
  validateHandlers(definition.builtins ?? [], true);
  const permissionCategories: readonly PermissionCategory[] | undefined =
    definition.permissions === undefined
      ? undefined
      : resolvePermissionCategories(definition.permissions);
  if (permissionCategories) {
    validateCommandPermissions(definition.commands, permissionCategories);
  } else {
    validatePermissionsDisabled(definition.commands);
  }
  const defaultPermissions =
    permissionCategories
      ?.filter((category) => category.enabledByDefault === true)
      .map((category) => category.name) ?? [];
  const profileStore: ProfileStoreContract =
    definition.runtime?.profileStore ??
    new ProfileStore({
      applicationId,
      appArguments,
      ...(profileDefinition.defaultName === undefined
        ? {}
        : { defaultName: profileDefinition.defaultName }),
      ...(profileDefinition.defaults === undefined
        ? {}
        : { defaults: profileDefinition.defaults }),
      ...(profileDefinition.validate === undefined
        ? {}
        : { validate: profileDefinition.validate }),
    });
  const secretStore: SecretStore =
    definition.runtime?.secretStore ?? new PlatformSecretStore(appArguments);

  const resolveProfile = async (requestedName?: string): Promise<Profile> =>
    profileStore.get(requestedName);
  const invalidateProfile = (profile: Profile) =>
    visitResources(resources, (resource) =>
      resource.invalidateProfile?.(appArguments.WithProfile(profile.name)),
    );
  const enabledPermissions = async (
    profileName: string,
  ): Promise<Set<string>> =>
    new Set(
      (await profileStore.getPermissions(profileName)) ?? defaultPermissions,
    );
  const contextFor = (
    profile: Profile,
    execution: ExecutionOptions,
    human = false,
  ): CommandContext => ({
    appArguments: appArguments.WithProfile(profile.name),
    profile,
    secrets: new ProfileSecrets(secretStore, applicationId, profile.name),
    fetch: fetchImplementation,
    signal: execution.signal,
    io: execution.io,
    cwd: execution.cwd,
    environment: execution.environment,
    // Plain lines only: JSON, JSON-RPC and execute callers never see progress.
    progress: human ? (message) => void execution.io.error.write(`${message}\n`) : () => undefined,
  });
  const executeInternal = async (
    argv: readonly string[],
    execution: ExecutionOptions,
  ): Promise<unknown> => {
    validateArgv(argv);
    execution.signal.throwIfAborted();
    const { input, output, error } = execution.io;
    const renderFailedResult = async (failure: CliError, json: boolean, presentation?: Parameters<typeof writeResult>[3]) => {
      try {
        if (!await waitForOutput(writeResult(output, failure.result, json, presentation), execution.signal))
          execution.failedResultOutput = true;
      }
      catch (writeError) {
        execution.failedResultOutput = true;
        throw failedCommandOutput(failure, writeError);
      }
    };
    let result: unknown;
    let capturedOutput = "";
    let capturedError = "";
    // Set once an action starts; earlier failures are parser (usage) errors.
    let parsed = false;
    const needsConfiguration = Symbol("needs exclusive onboarding");
    const program = new Command()
      .name(definition.name)
      .description(definition.description)
      .showSuggestionAfterError()
      .helpCommand(false)
      .option("--json", "Emit machine-readable JSON")
      .option("--verbose", "Show full diagnostics for a failure")
      .option(
        "--json-rpc",
        "Start a persistent newline-delimited JSON-RPC session",
      )
      .on("option:json-rpc", () => {
        // The sole transport invocation is handled by run; parsed occurrences here are misuse.
        throw rpcModeError;
      })
      .option(
        "-p, --profile <name>",
        "Use a profile for this command without switching the default",
      );

    if (definition.version) {
      program.version(definition.version);
    }

    program.configureOutput({
      writeOut: (text) => {
        capturedOutput += text;
      },
      // Parser errors become the thrown message, so every caller reports them exactly once.
      writeErr: (text) => {
        capturedError += text;
      },
    });
    let helpTarget: Command | undefined;
    program.on("beforeAllHelp", ({ command }: { command: Command }) => {
      if (!command.commands.length) return;
      // Recognized options and their values have already been parsed, including --profile.
      for (const word of command.args) {
        if (word === "--help" || word === "-h" || word === "--") return;
        if (word === "help" && command.createHelp().visibleCommands(command).some(child => child.name() === word)) return;
        if (word.startsWith("-")) continue;
        command.args = [word];
        helpTarget = command;
        rejectUnknownSubcommand(command);
        return;
      }
    });
    const installParserExit = (command: Command) => command.exitOverride(error => {
      const template = usageTemplate(command, error.code, command === helpTarget);
      if (template) {
        const message = error.code === "commander.missingMandatoryOptionValue"
          ? error.message : `error: unknown command '${command.args[0]}'`;
        throw new CliError(message, { code: "usage", next: [template] });
      }
      throw error;
    });
    installParserExit(program);
    // Commander's own output, so a bare group shows exactly what --help shows, examples included.
    const showHelp = (target: Command) => {
      if (execution.classification) return;
      const start = capturedOutput.length;
      target.outputHelp();
      result = { help: capturedOutput.slice(start).trimEnd() };
    };

    const {
      commands: profileCommands,
      configureProfile,
      configurationState,
      configurationError,
    } = createProfileCommands(
      definition,
      profileStore,
      {
        contextFor: (profile) => contextFor(profile, execution),
        stdinAvailable: execution.render,
        interactive: () =>
          execution.render &&
          program.opts().json !== true &&
          canPrompt(input, output) &&
          canPrompt(input, error),
      },
      invalidateProfile,
    );

    const ensureConfigured = async (
      profile: Profile,
      globals: GlobalOptions,
      exclusive: boolean,
    ): Promise<Profile> => {
      const state = await configurationState(profile);
      if (state.missingFields.length === 0 && !state.authenticationMissing) {
        return profile;
      }
      const interactive =
        execution.render &&
        globals.json !== true &&
        canPrompt(input, output) &&
        canPrompt(input, error);
      if (!interactive) {
        throw configurationError(profile, state);
      }
      if (!exclusive) throw needsConfiguration;
      await configureProfile(profile.name, {
        values: {},
        authOptions: {},
        interactive: true,
      });
      return resolveProfile(profile.name);
    };

    const runHandler = async (
      handler: CommandDefinition["run"],
      command: Command,
      commandInput: CommandInput,
      requiredPermission?: string,
      requiresConfiguredProfile = false,
      exclusive = false,
      view?: HumanView,
      runLocal?: CommandDefinition["runLocal"],
      additionalPermissions?: CommandDefinition["additionalPermissions"],
    ): Promise<void> => {
      if (execution.classification) {
        execution.classification.route = (!handler && !runLocal) || runLocal || (!requiresConfiguredProfile && !exclusive) ? "local" : "owner";
        return;
      }
      if (runLocal) {
        const globals = command.optsWithGlobals() as GlobalOptions;
        const context = {
          signal: execution.signal, io: execution.io, cwd: execution.cwd, environment: execution.environment,
          progress: execution.render && globals.json !== true
            ? (message: string) => void execution.io.error.write(`${message}\n`) : () => undefined,
        };
        const presentation = view && { view, cliName: definition.name, input: commandInput };
        try {
          result = await runLocal(commandInput, context);
          if (isStreamResult(result)) {
            execution.streamedJson = execution.render && globals.json === true;
            result = await consumeStreamResult(result, execution.signal, output, execution.streamedJson);
          }
        } catch (caught) {
          const interrupted = afterInterrupt(caught, execution.interrupt);
          const failure = interrupted instanceof Error && !(interrupted instanceof CliError)
            ? CliError.from(interrupted) : interrupted;
          if (execution.render && !execution.streamedJson && failure instanceof CliError && failure.result !== undefined)
            await renderFailedResult(failure, globals.json === true, presentation);
          throw failure;
        }
        if (execution.render && !execution.streamedJson) await writeResult(output, result, globals.json === true, presentation, execution.signal);
        return;
      }
      if (!handler) {
        showHelp(command);
        return;
      }
      let preparedPermissions: readonly string[] | undefined;
      const invoke = async (ownsExclusive: boolean) => {
        const globals = command.optsWithGlobals() as GlobalOptions;
        let profile = await resolveProfile(globals.profile);
        // Follow-ups name the profile only when the selected one is not the default.
        const defaultProfile =
          globals.profile === undefined ? profile.name : (await profileStore.list()).active;
        try {
          const enabled = requiredPermission ? await enabledPermissions(profile.name) : undefined;
          const admit = (permission: string) => {
            if (!enabled?.has(permission)) {
              throw new CliError(
                `Permission '${permission}' is disabled for profile '${profile.name}'.`,
                { code: "permission.denied", next: [["permissions", "grant", permission]] },
              );
            }
          };
          if (requiredPermission) admit(requiredPermission);
          if (additionalPermissions) {
            execution.signal.throwIfAborted();
            if (preparedPermissions === undefined) {
              const requirements = await additionalPermissions(commandInput, { cwd: execution.cwd, signal: execution.signal });
              if (!Array.isArray(requirements) || requirements.some(category => !permissionCategories?.some(known => known.name === category)))
                throw new CliError("The command requires an unknown permission category.", { code: "permission.unknown" });
              preparedPermissions = [...requirements];
            }
            for (const permission of preparedPermissions) admit(permission);
          }
          if (requiresConfiguredProfile)
            profile = await ensureConfigured(profile, globals, ownsExclusive);
          const context = contextFor(profile, execution, execution.render && globals.json !== true);
          context.signal.throwIfAborted();
          const presentation = view && {
            view, cliName: definition.name, profile: profile.name, defaultProfile, input: commandInput,
          };
          try {
            result = await handler(commandInput, context);
            if (isStreamResult(result)) {
              execution.streamedJson = execution.render && globals.json === true;
              result = await consumeStreamResult(result, execution.signal, output, execution.streamedJson);
            }
          } catch (caught) {
            const failure = afterInterrupt(caught, execution.interrupt);
            // A failed outcome still shows its data; `run` reports the reason and exit code.
            if (execution.render && !execution.streamedJson && failure instanceof CliError && failure.result !== undefined)
              await renderFailedResult(failure, globals.json === true, presentation);
            throw failure;
          }
          if (execution.render && !execution.streamedJson) {
            await writeResult(output, result, globals.json === true, presentation, execution.signal);
          }
        } catch (caught) {
          const interrupted = afterInterrupt(caught, execution.interrupt);
          // Every failure once a profile is selected carries it; control values pass untouched.
          const failure = interrupted instanceof Error && !(interrupted instanceof CliError)
            ? CliError.from(interrupted)
            : interrupted;
          if (failure instanceof CliError) {
            failure.profile = profile.name;
            failure.defaultProfile = defaultProfile;
          }
          throw failure;
        }
      };
      try {
        await gate.run(() => invoke(exclusive), execution.signal, exclusive);
      } catch (error) {
        if (error !== needsConfiguration) throw error;
        // Release the shared slot before rechecking/onboarding; the handler has not run yet.
        await gate.run(() => invoke(true), execution.signal, true);
      }
    };

    const addDefinition = (
      parent: Command,
      parentPath: string,
      item: CommandDefinition,
      configured = true,
      exclusive = false,
    ): void => {
      const parts = commandParts(item.name);
      const path = `${parentPath} ${parts.name}`;
      if (item.view && !item.run && !item.runLocal) {
        throw new Error(`Command '${path}' declares a view but has no handler.`);
      }
      const current = new Command(parts.name)
        .copyInheritedSettings(parent)
        .description(item.description)
        .configureOutput(parent.configureOutput())
        .allowExcessArguments(item.run === undefined && item.runLocal === undefined);
      installParserExit(current);
      if (item.group) current.helpGroup(`${item.group}:`);
      if (item.permission) {
        current.addHelpText(
          "after",
          `\nRequired permission: ${item.permission}\n`,
        );
      }
      addExamples(current, definition.name, item.examples);
      for (const argument of parts.arguments) {
        current.argument(argument);
      }
      for (const specification of item.options ?? []) {
        current.addOption(declaredOption(specification));
      }
      for (const child of item.children ?? []) {
        addDefinition(current, path, child, configured, exclusive);
      }
      current.showHelpAfterError(shortUsage(current, path));
      current.action(async (...parameters: unknown[]) => {
        const actionCommand = parameters.at(-1) as Command;
        if (!item.run && !item.runLocal) rejectUnknownSubcommand(actionCommand);
        parsed = true;
        const options = (parameters.at(-2) ?? {}) as Record<string, unknown>;
        const positional = parameters.slice(0, -2);
        const args = Object.fromEntries(
          actionCommand.registeredArguments.map((argument, index) => [
            argument.name(),
            positional[index],
          ]),
        );
        await runHandler(
          item.run,
          actionCommand,
          { args, options },
          item.permission,
          configured,
          exclusive,
          item.view,
          item.runLocal,
          item.additionalPermissions,
        );
      });
      parent.addCommand(current);
    };

    // Service commands lead the root help; Core's local configuration follows under its own heading.
    for (const item of definition.commands) {
      addDefinition(program, definition.name, item);
    }
    for (const item of profileCommands)
      addDefinition(program, definition.name, { group: "Configuration", ...item }, false, true);
    if (permissionCategories)
      addDefinition(
        program,
        definition.name,
        {
          group: "Configuration",
          ...createPermissionCommand(permissionCategories, profileStore, enabledPermissions),
        },
        false,
        true,
      );
    for (const item of definition.builtins ?? [])
      addDefinition(program, definition.name, item, false);
    if (!program.commands.some(child => child.name() === "help")) {
      // Parse 'help [command]' normally. Commander's implicit help command drops extra operands.
      const help = program.command("help [command]").description("display help for command")
        .helpOption(false).option("-h, --help", "display help for command")
        .allowExcessArguments(true);
      installParserExit(help);
      help.action((name?: string) => {
        const extra = help.args[1];
        if (extra !== undefined) throw new CliError(`error: unexpected argument '${extra}'\nUsage: ${definition.name} help [command]`, { code: "usage" });
        const target = name === undefined ? program : program.commands.find(child => child.name() === name);
        if (target) target.help();
        program.args = [name!];
        helpTarget = program;
        rejectUnknownSubcommand(program);
      });
    }
    program
      .allowExcessArguments(true)
      .showHelpAfterError(shortUsage(program, definition.name));
    addExamples(program, definition.name, definition.examples);

    program.action(async () => {
      rejectUnknownSubcommand(program);
      parsed = true;
      if (execution.classification) {
        execution.classification.route = canPrompt(input, output) && canPrompt(input, error) ? "owner" : "local";
        return;
      }
      await gate.run(
        async () => {
          const globals = program.opts() as GlobalOptions;
          if (
            execution.render &&
            globals.json !== true &&
            canPrompt(input, output) &&
            canPrompt(input, error)
          ) {
            const profile = await resolveProfile(globals.profile);
            const state = await configurationState(profile);
            if (state.missingFields.length > 0 || state.authenticationMissing) {
              result = await configureProfile(profile.name, {
                values: {},
                authOptions: {},
                interactive: true,
              });
              await writeResult(output, result, false, undefined, execution.signal);
              return;
            }
          }
          showHelp(program);
        },
        execution.signal,
        true,
      );
    });

    try {
      await program.parseAsync(["node", definition.name, ...argv]);
    } catch (error_) {
      if (error_ instanceof CommanderError) {
        if (error_.exitCode === 0) {
          if (execution.render) await writeOutput(output, capturedOutput, execution.signal);
          return execution.render
            ? undefined
            : { help: capturedOutput.trimEnd() };
        }
        const message = capturedError.trim() || error_.message;
        throw new CliError(message, { code: "usage" });
      }
      // An option parser rejected its value before any handler ran: that is invalid usage too.
      if (!parsed && error_ instanceof Error && !(error_ instanceof CliError))
        throw new CliError(error_.message, { code: "usage", cause: error_.cause });
      throw error_;
    }

    if (execution.render && capturedOutput) await writeOutput(output, capturedOutput, execution.signal);
    return result;
  };

  const execute = (argv: readonly string[], execution: ExecutionOptions): Promise<unknown> =>
    withDiagnostics(async () => {
      for (const name of definition.auth?.environmentKeys ?? []) rememberSecret(execution.environment[name]);
      try { return await executeInternal(argv, execution); }
      catch (error) {
        if (!(error instanceof Error)) throw diagnosticCause(error);
        if (error instanceof Error) {
          const safe = diagnosticCause(error);
          error.message = safe.message;
          if (safe.stack !== undefined) error.stack = safe.stack;
          if (safe.cause !== undefined) error.cause = safe.cause;
          if (error instanceof AggregateError && safe instanceof AggregateError) error.errors = safe.errors;
        }
        throw error;
      }
    });

  /**
   * The one place a CLI failure is reported: a JSON envelope, or the explanation with one line of
   * technical cause and follow-ups. `--verbose` adds the complete chain with frames.
   */
  const report = async (error: unknown, argv: readonly string[], stream: CliIo["error"], signal: AbortSignal, resultOnStderr = false): Promise<number> => {
    const verbose = globalFlagRequested(argv, "--verbose");
    const failure = machineError(error, { verbose });
    if (globalFlagRequested(argv, "--json")) {
      await waitForOutput(writeOutput(stream, `${JSON.stringify({ error: {
        ...failure,
        ...(resultOnStderr && error instanceof CliError && error.result !== undefined ? { result: error.result } : {}),
      } })}\n`), signal);
      return failure.exitCode;
    }
    const lines = [failure.message];
    // Usage and interrupted failures (any code at exit 130) stay at their one line.
    const cause = verbose || failure.code === "usage" || failure.exitCode === 130 ? undefined : conciseCause(failure);
    if (cause) lines.push(cause);
    // A rendered result carries its own suggestions; stderr adds them only without one.
    if (error instanceof CliError && (resultOnStderr || error.result === undefined)) {
      const next = nextCommands(error.next, definition.name, error.profile, error.defaultProfile);
      if (next.length) lines.push("Next:", ...next.map((line) => `  ${line}`));
    }
    if (!verbose && failure.code === "error") lines.push("Re-run with --verbose for the full diagnostic.");
    await waitForOutput(writeOutput(stream, `${lines.join("\n")}\n${verbose && failure.code !== "usage" ? diagnosticText(failure) : ""}`), signal);
    return failure.exitCode;
  };

  const executionFor = (
    render: boolean,
    invocation: CliInvocation = {},
  ): ExecutionOptions => ({
    render,
    io: {
      input: invocation.input ?? defaultIo.input,
      output: invocation.output ?? defaultIo.output,
      error: invocation.error ?? defaultIo.error,
    },
    signal: invocation.signal
      ? AbortSignal.any([lifetime.signal, invocation.signal])
      : lifetime.signal,
    ...(invocation.signal ? { interrupt: invocation.signal } : {}),
    cwd: invocation.cwd ?? process.cwd(),
    environment: Object.freeze({ ...(invocation.environment ?? process.env) }),
  });

  return {
    async classify(argv, invocation = {}) {
      // A persistent transport always belongs to the owner; malformed mixed invocations are usage.
      if (argv.length === 1 && argv[0] === "--json-rpc") return "owner";
      const classification: { route: "local" | "owner" } = { route: "local" };
      await track(async () => {
        try { await executeInternal(argv, { ...executionFor(false, invocation), classification }); }
        catch (error) {
          if (!(error instanceof CliError) || !["usage", "usage.jsonRpc"].includes(error.code)) throw error;
        }
      });
      return classification.route;
    },
    async run(argv = process.argv.slice(2), invocation = {}): Promise<number> {
      const execution = executionFor(true, invocation);
      try {
        return await track(async () => {
          validateArgv(argv);
          if (argv.length === 1 && argv[0] === "--json-rpc") {
            await runJsonRpc({
              input: execution.io.input,
              output: execution.io.output,
              signal: execution.signal,
              execute: (rpcArguments) =>
                execute(rpcArguments, {
                  ...execution,
                  render: false,
                  signal: execution.signal,
                }).catch((error: unknown) => {
                  // Also before the handler runs: while queued or checking the profile.
                  throw afterInterrupt(error, invocation.signal);
                }),
            });
            return 0;
          }
          await execute(argv, execution);
          return 0;
        });
      } catch (error) {
        const failure = afterInterrupt(error, invocation.signal);
        if (failure instanceof CliError && failure.code === "output.brokenPipe" && failure.exitCode === 141) return 141;
        const status = await report(failure, argv, execution.io.error, execution.signal, execution.streamedJson || execution.failedResultOutput);
        return invocation.signal?.aborted ? 130 : status;
      }
    },
    execute(argv, signal): Promise<unknown> {
      const execution = executionFor(false, signal ? { signal } : {});
      return track(() => execute(argv, execution)).catch((error: unknown) => {
        throw afterInterrupt(error, signal);
      });
    },
    dispose(): Promise<void> {
      if (!disposal) {
        disposal = Promise.resolve().then(async () => {
          lifetime.abort(new Error("CLI application is closing."));
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled([...active]),
              new Promise((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new Error("CLI shutdown timed out waiting for commands."),
                    ),
                  5000,
                );
              }),
            ]);
          } finally {
            clearTimeout(timer);
            await visitResources(resources, (resource) => resource.dispose());
          }
        });
      }
      return disposal;
    },
  };
}
