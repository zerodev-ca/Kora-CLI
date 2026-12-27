import fs from "fs";
import path from "path";
import { KoraError } from "../client.js";
import { LicenseCommands } from "./licenses.js";

export class TraceCommands {
    constructor(cli) {
        this.cli = cli;
    }

    names() {
        return ["mark", "trace", "placeholders"];
    }

    help() {
        return {
            title: "Trace leaks",
            rows: [
                ["kora mark LICENSE FILE [-o FILE]", "Fill in the placeholders of a file or ZIP"],
                ["kora mark LICENSE FILE --hidden", "Also hide the license's mark in its JavaScript"],
                ["kora placeholders", "List the placeholders you can use"],
                ["kora trace FILE", "Find whose copy a file or ZIP is"],
                ["kora trace URL", "Find whose copy a website runs"]
            ],
            note: "Put a placeholder such as %%__KORA_TRACE__%% in your code. Mark first, then obfuscate. Use --hidden on the obfuscated file."
        };
    }

    async run(name, args, flags) {
        switch (name) {
            case "mark":
                return this.mark(args[0], args[1], flags);
            case "placeholders":
                return this.placeholders();
            default:
                return this.trace(args[0]);
        }
    }

    async placeholders() {
        const { placeholders } = await this.cli.client().call("GET", "/placeholders");
        if (this.cli.out.json) return this.cli.out.data(placeholders);
        this.cli.out.table(placeholders, [{ label: "Placeholder", get: row => row.token }]);
    }

    read(file) {
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new KoraError(`"${file}" is not a file. Put folders in a ZIP first.`, 0);
        return fs.readFileSync(file);
    }

    async mark(reference, file, flags) {
        if (!reference || !file) throw new KoraError("Name the license and the file, for example kora mark KEY build.zip.", 0);
        const content = this.read(file);
        const license = await new LicenseCommands(this.cli).resolve(reference);
        const { data, headers } = await this.cli.client().upload(`/licenses/${license.id}/mark${flags.hidden ? "?hidden=true" : ""}`, content);
        if (flags.output === "-") return process.stdout.write(data);
        const output = flags.output ? flags.output : path.join(path.dirname(file), `${path.parse(file).name}-${license.key.slice(0, 5).replace(/-/g, "")}${path.extname(file)}`);
        fs.writeFileSync(output, data);
        if (this.cli.out.json) return this.cli.out.data({ file: output, key: license.key, marks: Number(headers.get("x-kora-marks")), strength: Number(headers.get("x-kora-strength")) });
        this.cli.out.done(`Saved ${this.cli.out.bold(output)} for ${license.customer_name}, ${headers.get("x-kora-marks")} replaced${flags.hidden ? `, hidden mark ${this.level(Number(headers.get("x-kora-strength")))}` : ""}.`);
        if (headers.get("x-kora-unknown")) this.cli.out.print(this.cli.out.yellow(`These placeholders do not exist: ${headers.get("x-kora-unknown")}`));
    }

    level(strength) {
        if (strength >= 120) return "strong";
        return strength >= 50 ? "medium" : "weak";
    }

    reason({ type, placeholder, confidence }) {
        switch (type) {
            case "hidden":
                return `hidden mark ${(Math.floor(confidence * 100000) / 1000).toFixed(2)}%`;
            case "placeholder":
                return `placeholder ${placeholder}`;
            default:
                return type === "trace" ? "trace ID" : "license key";
        }
    }

    async page(address) {
        const response = await fetch(address, { signal: AbortSignal.timeout(20000) }).catch(error => {
            throw new KoraError(`Could not reach ${address}: ${error.cause ? error.cause.message : error.message}`, 0, 2);
        });
        if (!response.ok) throw new KoraError(`${address} answered with status ${response.status}`, response.status);
        return response;
    }

    async site(address) {
        const response = await this.page(address);
        const html = await response.text();
        const origin = new URL(response.url).origin;
        const files = [...new Set([...html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']?([^"'\s>]+)/gi)].map(([, link]) => link.replaceAll("&amp;", "&")).filter(link => URL.canParse(link, response.url)).map(link => new URL(link, response.url).href))].filter(link => new URL(link).origin === origin).slice(0, 50);
        const texts = await Promise.all(files.map(link => this.page(link).then(file => file.text()).catch(() => "")));
        return Buffer.from([html, ...texts.map(text => `<script>${text}</script>`)].join("\n"), "utf8");
    }

    async trace(source) {
        if (!source) throw new KoraError("Name a file or a website, for example kora trace leaked.zip.", 0);
        const content = /^https?:\/\//i.test(source) ? await this.site(source) : this.read(source);
        const { licenses } = JSON.parse((await this.cli.client().upload("/licenses/trace", content)).data.toString("utf8"));
        if (licenses.length === 0) process.exitCode = 1;
        if (this.cli.out.json) return this.cli.out.data(licenses);
        this.cli.out.table(licenses, [
            { label: "Customer", get: row => this.cli.out.bold(row.customer_name) },
            { label: "Product", get: row => row.product_name },
            { label: "Key", get: row => row.key },
            { label: "Status", get: row => this.cli.out.tone(row.status) },
            { label: "Found By", get: row => row.matches ? [...new Set(row.matches.map(match => this.reason(match)))].join(", ") : "trace ID" }
        ]);
    }
}
