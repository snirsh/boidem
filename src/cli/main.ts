import { parseArgs, type ParseArgsConfig } from 'node:util';
import { deploy } from './deploy.js';
import { keygen } from './device.js';
import { CliError, type Io } from './io.js';

type Options = NonNullable<ParseArgsConfig['options']>;
type Command = {
  usage: string;
  summary: string;
  options: Options;
  run: (io: Io, positionals: string[], values: Record<string, string | boolean | undefined>) => Promise<void>;
};

const notYet = (name: string, summary: string): [string, Command] => [
  name,
  {
    usage: name,
    summary: `${summary} (not yet)`,
    options: {},
    run: async () => {
      throw new CliError(`not yet: \`boidem ${name}\` comes in a later slice`);
    },
  },
];

const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

const COMMANDS = new Map<string, Command>([
  [
    'deploy',
    {
      usage:
        'deploy <dir|file.html> [--slug <slug>] [--replace <deployId> | --force] [--public | --private] [--unlisted | --listed] [--base-url <url>]',
      summary: 'deploy a directory with an index.html, or a single .html file',
      options: {
        slug: { type: 'string' },
        replace: { type: 'string' },
        force: { type: 'boolean' },
        public: { type: 'boolean' },
        private: { type: 'boolean' },
        unlisted: { type: 'boolean' },
        listed: { type: 'boolean' },
        'base-url': { type: 'string' },
      },
      run: async (io, positionals, values) => {
        const [input, ...extra] = positionals;
        if (input === undefined || extra.length > 0)
          throw new CliError('deploy takes exactly one directory or .html file', 2);
        if (values.public && values.private) throw new CliError('pass --public or --private, not both', 2);
        if (values.unlisted && values.listed) throw new CliError('pass --unlisted or --listed, not both', 2);
        await deploy(io, {
          input,
          slug: str(values.slug),
          baseUrl: str(values['base-url']),
          replace: str(values.replace),
          force: values.force === true,
          visibility: values.public ? 'public' : values.private ? 'private' : null,
          listed: values.unlisted ? false : values.listed ? true : null,
        });
      },
    },
  ],
  [
    'device keygen',
    {
      usage: 'device keygen <deviceId> [--name <name>] [--force]',
      summary: "derive this machine's device key from UPLOAD_HMAC_KEY read on stdin",
      options: { name: { type: 'string' }, force: { type: 'boolean' } },
      run: async (io, positionals, values) => {
        const [deviceId, ...extra] = positionals;
        if (deviceId === undefined || extra.length > 0)
          throw new CliError('device keygen takes exactly one device id', 2);
        await keygen(io, deviceId, { name: str(values.name), force: values.force === true });
      },
    },
  ],
  notYet('device add', 'register a machine with the passkey'),
  notYet('ls', 'list sites'),
  notYet('rm', 'archive a site'),
  notYet('revive', 'restore an archived site'),
  notYet('visibility', 'make a site public or private'),
  notYet('init', 'set up a project for agents'),
]);

function help(): string {
  const width = Math.max(...[...COMMANDS.keys()].map((name) => name.length));
  const lines = [...COMMANDS].map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`);
  return `usage: boidem <command> [options]\n\ncommands:\n${lines.join('\n')}\n\nRun \`boidem <command> --help\` for its options.\n`;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [first, second] = argv;
  if (first === undefined || first === '--help' || first === '-h' || first === 'help') {
    (first === undefined ? io.stderr : io.stdout).write(help());
    return first === undefined ? 2 : 0;
  }
  const name = COMMANDS.has(`${first} ${second}`) ? `${first} ${second}` : first;
  const command = COMMANDS.get(name);
  if (!command) {
    io.stderr.write(`boidem: unknown command ${JSON.stringify(name)}\n\n${help()}`);
    return 2;
  }
  try {
    const rest = argv.slice(name.split(' ').length);
    const { values, positionals } = parseArgs({
      args: rest,
      options: { ...command.options, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
      strict: true,
    });
    if (values.help) {
      io.stdout.write(`usage: boidem ${command.usage}\n`);
      return 0;
    }
    await command.run(io, positionals, values);
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr.write(`boidem: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof TypeError && 'code' in err && String(err.code).startsWith('ERR_PARSE_ARGS')) {
      io.stderr.write(`boidem: ${err.message}\nusage: boidem ${command.usage}\n`);
      return 2;
    }
    throw err;
  }
}
