import { Command } from "@thesiclab/trailcam-utils/cli";
import { doctorHelp } from "../cli/command-help";
import { doctorExitCode, formatDoctor, localDoctorEnvironment, runDoctor } from "../trailcam/doctor";

export default class Doctor extends Command {
	static description = doctorHelp.description;
	static examples = ["trailcam doctor"];

	async run(): Promise<void> {
		await this.parse(Doctor);
		const results = await runDoctor(localDoctorEnvironment());
		process.stdout.write(`${formatDoctor(results)}\n`);
		process.exitCode = doctorExitCode(results);
	}
}
