#!/usr/bin/env node
import { DOCTOR_USAGE, runDoctor } from "./lib/doctor.mjs";
import { INIT_USAGE, runInit } from "./lib/init.mjs";

const usage = `Usage: emdash-memberships <command> [options]

Commands:
  init     Write the starter theme files a new site needs
  doctor   Check an existing site against the theme contract

Run "emdash-memberships <command> --help" for a command's own options.
`;

const [command, ...rest] = process.argv.slice(2);

try {
	switch (command) {
		case "init":
			await runInit(rest);
			break;
		case "doctor":
			await runDoctor(rest);
			break;
		case "--help":
		case "-h":
		case undefined:
			console.log(usage);
			break;
		case "help":
			if (rest[0] === "init") console.log(INIT_USAGE);
			else if (rest[0] === "doctor") console.log(DOCTOR_USAGE);
			else console.log(usage);
			break;
		default:
			console.error(`Unknown command "${command}".\n`);
			console.error(usage);
			process.exitCode = 1;
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
