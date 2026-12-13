// Leaf-key configuration management for the files Pi and its plugins read from the agent dir.
// Pure helpers: no file access, so they are easy to test.

export const DEFAULT_MARKER = "$default";

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The managed leaves of a template: every scalar or array, walking objects. A `{"$default": v}`
 * object is a leaf set only when the key is absent.
 */
export function templateLeaves(template, prefix = []) {
	const leaves = [];
	for (const [key, value] of Object.entries(template)) {
		const path = [...prefix, key];
		if (isPlainObject(value) && Object.keys(value).length === 1 && DEFAULT_MARKER in value) {
			leaves.push({ path, value: value[DEFAULT_MARKER], onlyIfAbsent: true });
		} else if (isPlainObject(value)) {
			leaves.push(...templateLeaves(value, path));
		} else {
			leaves.push({ path, value, onlyIfAbsent: false });
		}
	}
	return leaves;
}

/** Replaces `${NAME}` in every string of a JSON value. Unknown names are an error. */
export function substitute(value, vars) {
	if (typeof value === "string") {
		return value.replace(/\$\{([A-Z_]+)\}/g, (_, name) => {
			if (!(name in vars)) throw new Error(`unknown template variable \${${name}}`);
			return vars[name];
		});
	}
	if (Array.isArray(value)) return value.map((item) => substitute(item, vars));
	if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)]));
	return value;
}

export const pathKey = (path) => JSON.stringify(path);

export function getAt(object, path) {
	let current = object;
	for (const key of path) {
		if (!isPlainObject(current) || !Object.hasOwn(current, key)) return { exists: false };
		current = current[key];
	}
	return { exists: true, value: current };
}

/** Sets a leaf, creating parent objects. Fails rather than replacing a non-object parent. */
export function setAt(object, path, value) {
	let current = object;
	for (const key of path.slice(0, -1)) {
		if (!Object.hasOwn(current, key)) current[key] = {};
		if (!isPlainObject(current[key])) {
			throw new Error(`cannot set ${path.join(".")}: ${key} is not an object`);
		}
		current = current[key];
	}
	current[path.at(-1)] = structuredClone(value);
}

/** Deletes a leaf, then any parent objects the deletion left empty. */
export function deleteAt(object, path) {
	const parents = [object];
	for (const key of path.slice(0, -1)) {
		const next = parents.at(-1)[key];
		if (!isPlainObject(next)) return;
		parents.push(next);
	}
	delete parents.at(-1)[path.at(-1)];
	for (let depth = parents.length - 1; depth > 0; depth--) {
		if (Object.keys(parents[depth]).length > 0) break;
		delete parents[depth - 1][path[depth - 1]];
	}
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Applies a template's leaves to a parsed file. `prior` maps a leaf's path key to the value it had
 * before mypi first managed it ({ existed, value, set }), where `set` is what mypi wrote; it is updated in place for newly managed
 * leaves, and leaves no longer in the template are restored and dropped from it.
 * Returns the list of changes; `document` is modified in place.
 */
export function applyLeaves(document, template, prior) {
	const changes = [];
	const leaves = templateLeaves(template);
	const managed = new Set(leaves.map((leaf) => pathKey(leaf.path)));

	for (const [key, before] of Object.entries(prior)) {
		if (managed.has(key)) continue;
		changes.push(...restoreLeaf(document, JSON.parse(key), before));
		delete prior[key];
	}

	for (const leaf of leaves) {
		const key = pathKey(leaf.path);
		const current = getAt(document, leaf.path);
		if (leaf.onlyIfAbsent && current.exists) continue;
		if (!Object.hasOwn(prior, key)) {
			prior[key] = current.exists ? { existed: true, value: structuredClone(current.value) } : { existed: false };
		}
		prior[key].set = structuredClone(leaf.value);
		if (current.exists && sameJson(current.value, leaf.value)) continue;
		setAt(document, leaf.path, leaf.value);
		changes.push({ path: leaf.path, from: current.exists ? current.value : undefined, to: leaf.value });
	}
	return changes;
}

/** Restores every recorded leaf; returns the changes. */
export function restoreLeaves(document, prior) {
	const changes = [];
	for (const [key, before] of Object.entries(prior)) changes.push(...restoreLeaf(document, JSON.parse(key), before));
	return changes;
}

function restoreLeaf(document, path, before) {
	const current = getAt(document, path);
	// A value changed since mypi set it is the user's now; leave it.
	if (Object.hasOwn(before, "set") && current.exists && !sameJson(current.value, before.set)) return [];
	if (before.existed) {
		if (current.exists && sameJson(current.value, before.value)) return [];
		setAt(document, path, before.value);
		return [{ path, from: current.exists ? current.value : undefined, to: before.value }];
	}
	if (!current.exists) return [];
	deleteAt(document, path);
	return [{ path, from: current.value, to: undefined }];
}

/** The source string of a Pi `packages` entry (a string or `{ source }`). */
export const packageSource = (entry) => (typeof entry === "string" ? entry : entry?.source);

/** True for a local-path package source (not npm:, git:, or a URL). */
export const isLocalSource = (source) =>
	typeof source === "string" && !/^(npm|git|jsr):/.test(source) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source);
