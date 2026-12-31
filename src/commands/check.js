import fs from "fs";
import os from "os";
import { execFileSync } from "child_process";
import { createHash, createPublicKey, verify } from "crypto";
import { Client, KoraError } from "../client.js";

export class CheckCommands {
    constructor(cli) {
        this.cli = cli;
    }

    names() {
        return ["validate", "activate", "deactivate", "verify-offline", "fingerprint", "public-key"];
    }

    help() {
        return {
            title: "Test like your product does",
            rows: [
                ["kora validate --key KEY [--product P] [--fingerprint ID] [--version V]", "Exit 0 valid, 1 rejected, 2 unreachable"],
                ["kora activate --key KEY [--product P] [--fingerprint ID]", "Take a seat for this machine, then validate"],
                ["kora deactivate --key KEY [--fingerprint ID]", "Free this machine's seat"],
                ["kora verify-offline --file FILE [--public-key FILE]", "Check a signed license file with no network"],
                ["kora public-key", "The key that signs answers and files"],
                ["kora fingerprint", "This machine's id, sent as hwid"]
            ],
            note: "These use the signed-in server, or --url. --fingerprint defaults to this machine's id."
        };
    }

    async run(name, args, flags) {
        switch (name) {
            case "fingerprint":
                return this.cli.out.json ? this.cli.out.data({ fingerprint: this.fingerprint() }) : this.cli.out.print(this.fingerprint());
            case "public-key":
                return this.publicKey();
            case "verify-offline":
                return this.offline(flags);
            case "deactivate":
                return this.deactivate(flags);
            default:
                return this.validate(name, flags);
        }
    }

    client() {
        if (this.cli.flags.url) return new Client(this.cli.flags.url.replace(/\/api\/v1\/?$/, ""), process.env.KORA_API_KEY);
        const account = this.cli.client(true);
        if (account) return account;
        if (process.env.KORA_URL) return new Client(process.env.KORA_URL, process.env.KORA_API_KEY);
        throw new KoraError("Pass --url or run kora login first.", 0);
    }

    fingerprint() {
        const read = (command, args, pattern) => {
            try {
                const match = execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).match(pattern);
                return match ? match[1] : "";
            } catch {
                return "";
            }
        };
        const machine = (() => {
            switch (process.platform) {
                case "darwin":
                    return read("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], /"IOPlatformUUID" = "([^"]+)"/);
                case "win32":
                    return read("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], /MachineGuid\s+REG_SZ\s+(\S+)/);
                default:
                    return ["/etc/machine-id", "/var/lib/dbus/machine-id"].filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, "utf8").trim()).concat([""])[0];
            }
        })();
        return createHash("sha256").update(`kora:${machine ? machine : os.hostname()}`).digest("hex").slice(0, 32);
    }

    body(flags) {
        return { license_key: flags.key, hwid: flags.fingerprint ? flags.fingerprint : this.fingerprint(), ...(flags.product ? { product_name: flags.product } : {}), ...(flags.version ? { version: flags.version } : {}) };
    }

    async answer(path, flags, field) {
        const reply = await this.client().send("POST", path, this.body(flags));
        if (reply.data === null || typeof reply.data[field] !== "boolean" || typeof reply.data.code !== "string") throw new KoraError(reply.data !== null && reply.data.error ? reply.data.error : `Kora answered with status ${reply.status}`, reply.status, 2);
        return reply.data;
    }

    async validate(name, flags) {
        if (!flags.key) throw new KoraError("Pass --key.", 0);
        const result = await this.answer(`/licenses/${name}`, flags, "valid");
        if (this.cli.out.json) this.cli.out.data(result);
        if (!this.cli.out.json) this.cli.out.print(`${this.cli.out.badge(result.valid ? "VALID" : String(result.code).toUpperCase(), result.valid)} ${result.message}`);
        if (!result.valid) process.exitCode = 1;
    }

    async deactivate(flags) {
        if (!flags.key) throw new KoraError("Pass --key.", 0);
        const result = await this.answer("/licenses/deactivate", flags, "success");
        if (this.cli.out.json) this.cli.out.data(result);
        if (!this.cli.out.json) this.cli.out.print(`${this.cli.out.badge(result.success ? "RELEASED" : String(result.code).toUpperCase(), result.success)} ${result.message}`);
        if (!result.success) process.exitCode = 1;
    }

    async key(flags) {
        if (flags["public-key"]) return fs.readFileSync(flags["public-key"], "utf8");
        if (process.env.KORA_PUBLIC_KEY) return process.env.KORA_PUBLIC_KEY.replace(/\\n/g, "\n");
        return (await this.client().send("GET", "/public-key", undefined, { auth: false })).data.publicKey;
    }

    async publicKey() {
        const key = await this.key({});
        if (this.cli.out.json) return this.cli.out.data({ publicKey: key });
        process.stdout.write(key.endsWith("\n") ? key : `${key}\n`);
    }

    async offline(flags) {
        if (!flags.file) throw new KoraError("Pass --file.", 0);
        const [payload, signature] = fs.readFileSync(flags.file, "utf8").trim().split(".");
        if (!payload || !signature) throw new KoraError("That is not a Kora license file.", 0);
        const text = Buffer.from(payload, "base64url").toString("utf8");
        const authentic = verify(null, Buffer.from(text, "utf8"), createPublicKey(await this.key(flags)), Buffer.from(signature, "base64url"));
        const license = authentic ? JSON.parse(text) : null;
        const problem = !authentic ? "signature does not match" : (!(Date.parse(license.refresh_after) >= Date.now()) ? "needs a refresh online" : (license.expires_at !== null && !(Date.parse(license.expires_at) >= Date.now()) ? "expired" : ""));
        if (this.cli.out.json) this.cli.out.data({ valid: problem === "", problem: problem ? problem : null, license });
        if (!this.cli.out.json && problem) this.cli.out.print(`${this.cli.out.badge("INVALID", false)} ${problem}`);
        if (!this.cli.out.json && !problem) {
            this.cli.out.print(`${this.cli.out.badge("VALID", true)} Signed by your Kora server`);
            this.cli.out.print();
            this.cli.out.pairs([["Key", this.cli.out.bold(license.key)], ["Product", license.product.name], ["Customer", license.customer ? license.customer.name : null], ["Expires", license.expires_at ? this.cli.out.date(license.expires_at) : this.cli.out.dim("never")], ["Refresh after", this.cli.out.date(license.refresh_after)]]);
        }
        if (problem) process.exitCode = 1;
    }
}
