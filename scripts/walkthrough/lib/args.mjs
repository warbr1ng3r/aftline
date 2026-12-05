// Argument parsing for the pipeline's command-line scripts. Not a command.
//
//   const { positional, flags, values } = parseArgs(process.argv.slice(2), {
//     value: ["--port", "--scene"], number: ["--port"], many: ["--scene"] });
//
// Arguments that start with "--" are options: a boolean flag, or one that takes the next argument as its value when its
// name is listed in `value`. A name listed in `many` may be given more than once and its value is always an array. Names
// listed in `number` are converted with Number(). Everything else is positional, in order.

export function parseArgs(argv, { value = [], number = [], many = [] } = {}) {
  const positional = [];
  const flags = [];
  const values = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--") { positional.push(...argv.slice(index + 1)); break; }
    if (!argument.startsWith("--")) { positional.push(argument); continue; }
    if (value.includes(argument)) {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${argument} needs a value.`);
      const converted = number.includes(argument) ? Number(next) : next;
      if (number.includes(argument) && !Number.isFinite(converted)) throw new Error(`${argument} needs a number, received "${next}".`);
      if (many.includes(argument)) (values[argument] ??= []).push(converted);
      else {
        if (Object.hasOwn(values, argument)) throw new Error(`${argument} was given more than once.`);
        values[argument] = converted;
      }
    } else flags.push(argument);
  }
  return { positional, flags, values };
}

/** The value option's value, or the fallback. */
export function one(values, name, fallback) {
  const found = values[name];
  if (found === undefined || Array.isArray(found)) return fallback;
  return found;
}

/** Every value of a repeatable option. */
export const many = (values, name) => values[name] ?? [];
