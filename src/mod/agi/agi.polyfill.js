/*
	AGI polyfills

	Otto, the interpreter behind AGI, implements ECMAScript 5. This script
	adds the built-in functions and objects of later editions that need no
	new syntax, and replaces the Otto built-ins that give wrong answers.
	installPolyfills (agi.polyfill.go) runs it once in every VM. It evaluates
	to a function that takes the helpers written in Go ("native").

	Rules for changes here:
	- ECMAScript 5 syntax only: Otto cannot parse anything newer.
	- Every property is non-enumerable, as on a real built-in, so for-in
	  loops over arrays, strings and objects list what they listed before.
	- A built-in Otto already has stays (add), unless it is wrong; then it
	  is replaced (replace) and the replacement says why.
	- String positions count UTF-16 code units. String functions that take a
	  position are written in Go (agi.polyfill.go), which maps positions to
	  bytes without rescanning the string.
	- There is no Symbol, so an iterable object keeps its iterator function
	  under the non-enumerable key "@@iterator", as core-js does without
	  Symbol. Array.from, Object.fromEntries and the Map and Set
	  constructors accept those, arrays, array-likes and strings.
	- This runs for every request, and Otto is slow at JavaScript function
	  calls and at creating functions. So methods are handed over in groups
	  (one object literal, one add or replace call), and the Map and Set
	  family is only built when a script first uses it.
*/
(function (global) {
	return function (native) {
		var hasOwn = Object.prototype.hasOwnProperty;
		var toStringTag = Object.prototype.toString;
		var AP = Array.prototype;
		var SP = String.prototype;
		var MAX_SAFE_INTEGER = 9007199254740991;

		//One descriptor for every method: creating objects costs time
		var descriptor = { value: undefined, writable: true, enumerable: false, configurable: true };

		// add puts each method of methods on obj that obj does not have yet,
		// non-enumerable like a built-in
		function add(obj, methods) {
			for (var name in methods) {
				if (!(name in obj)) {
					descriptor.value = methods[name];
					Object.defineProperty(obj, name, descriptor);
				}
			}
			descriptor.value = undefined;
		}

		// replace puts each method of methods on obj, over Otto's own
		function replace(obj, methods) {
			for (var name in methods) {
				descriptor.value = methods[name];
				Object.defineProperty(obj, name, descriptor);
			}
			descriptor.value = undefined;
		}

		function toInteger(v) {
			var n = Number(v);
			if (n !== n) {
				return 0;
			}
			if (n === 0 || n === Infinity || n === -Infinity) {
				return n;
			}
			return n < 0 ? Math.ceil(n) : Math.floor(n);
		}

		function toLength(v) {
			var n = toInteger(v);
			return n <= 0 ? 0 : Math.min(n, MAX_SAFE_INTEGER);
		}

		// relativeIndex reads a start or end argument: negative counts from
		// the end, and the result is clamped to [0, len]
		function relativeIndex(v, len) {
			var n = toInteger(v);
			return n < 0 ? Math.max(len + n, 0) : Math.min(n, len);
		}

		function toObject(v, what) {
			if (v === null || v === undefined) {
				throw new TypeError(what + " called on null or undefined");
			}
			return Object(v);
		}

		function callable(fn) {
			if (typeof fn !== "function") {
				throw new TypeError(String(fn) + " is not a function");
			}
			return fn;
		}

		function isRegExp(v) {
			return toStringTag.call(v) === "[object RegExp]";
		}

		function isObject(v) {
			return v !== null && (typeof v === "object" || typeof v === "function");
		}

		/*
			Iterators
		*/

		function Iterator(step) {
			Object.defineProperty(this, "@@step", { value: step });
		}
		add(Iterator.prototype, {
			next: function () {
				return this["@@step"]();
			},
			"@@iterator": function () {
				return this;
			}
		});

		function result(value, done) {
			return { value: value, done: done };
		}

		// forOf calls fn with every value of an iterable: a string (by code
		// point), an object with an "@@iterator" function, or, when
		// arrayLikes is true or the object is an array or has a length, its
		// indexed values.
		function forOf(iterable, fn, arrayLikes) {
			if (typeof iterable === "string") {
				//Otto splits a string by code point, which is what iterating it yields
				var chars = iterable.split("");
				for (var c = 0; c < chars.length; c++) {
					fn(chars[c]);
				}
				return;
			}
			if (iterable === null || iterable === undefined) {
				throw new TypeError(iterable + " is not iterable");
			}
			var obj = Object(iterable);
			var getIterator = obj["@@iterator"];
			if (typeof getIterator === "function") {
				var it = getIterator.call(obj);
				for (var step = it.next(); !step.done; step = it.next()) {
					fn(step.value);
				}
				return;
			}
			if (!arrayLikes && !Array.isArray(obj) && typeof obj.length !== "number") {
				throw new TypeError(String(iterable) + " is not iterable");
			}
			var len = toLength(obj.length);
			for (var i = 0; i < len; i++) {
				fn(obj[i]);
			}
		}

		function arrayIterator(o, kind) {
			var i = 0;
			return new Iterator(function () {
				if (o === undefined || i >= toLength(o.length)) {
					o = undefined;
					return result(undefined, true);
				}
				var k = i++;
				return result(kind === "keys" ? k : kind === "values" ? o[k] : [k, o[k]], false);
			});
		}

		/*
			globalThis
		*/

		add(global, { globalThis: global });

		/*
			Array
		*/

		add(Array, {
			from: function (items, mapFn, thisArg) {
				if (mapFn !== undefined) {
					callable(mapFn);
				}
				var out = [];
				forOf(items, function (v) {
					out.push(mapFn ? mapFn.call(thisArg, v, out.length) : v);
				}, true);
				return out;
			},
			of: function () {
				return AP.slice.call(arguments);
			}
		});

		function findFrom(o, fn, thisArg, fromEnd) {
			callable(fn);
			var len = toLength(o.length);
			for (var n = 0; n < len; n++) {
				var i = fromEnd ? len - 1 - n : n;
				if (fn.call(thisArg, o[i], i, o)) {
					return i;
				}
			}
			return -1;
		}

		function flattenInto(out, source, depth) {
			var len = toLength(source.length);
			for (var i = 0; i < len; i++) {
				if (i in source) {
					var el = source[i];
					if (depth > 0 && Array.isArray(el)) {
						flattenInto(out, el, depth - 1);
					} else {
						out.push(el);
					}
				}
			}
			return out;
		}

		function copyOf(o) {
			var len = toLength(o.length);
			var out = new Array(len);
			for (var i = 0; i < len; i++) {
				out[i] = o[i];
			}
			return out;
		}

		add(AP, {
			includes: function (search, fromIndex) {
				var o = toObject(this, "Array.prototype.includes");
				var len = toLength(o.length);
				for (var i = relativeIndex(fromIndex, len); i < len; i++) {
					var v = o[i];
					if (v === search || (v !== v && search !== search)) {
						return true;
					}
				}
				return false;
			},
			find: function (fn, thisArg) {
				var o = toObject(this, "Array.prototype.find");
				var i = findFrom(o, fn, thisArg, false);
				return i < 0 ? undefined : o[i];
			},
			findIndex: function (fn, thisArg) {
				return findFrom(toObject(this, "Array.prototype.findIndex"), fn, thisArg, false);
			},
			findLast: function (fn, thisArg) {
				var o = toObject(this, "Array.prototype.findLast");
				var i = findFrom(o, fn, thisArg, true);
				return i < 0 ? undefined : o[i];
			},
			findLastIndex: function (fn, thisArg) {
				return findFrom(toObject(this, "Array.prototype.findLastIndex"), fn, thisArg, true);
			},
			fill: function (value, start, end) {
				var o = toObject(this, "Array.prototype.fill");
				var len = toLength(o.length);
				var to = end === undefined ? len : relativeIndex(end, len);
				for (var i = relativeIndex(start, len); i < to; i++) {
					o[i] = value;
				}
				return o;
			},
			copyWithin: function (target, start, end) {
				var o = toObject(this, "Array.prototype.copyWithin");
				var len = toLength(o.length);
				var to = relativeIndex(target, len);
				var from = relativeIndex(start, len);
				var last = end === undefined ? len : relativeIndex(end, len);
				var count = Math.min(last - from, len - to);
				var dir = 1;
				if (from < to && to < from + count) {
					//Overlapping, moving right: copy from the end
					dir = -1;
					from += count - 1;
					to += count - 1;
				}
				for (; count > 0; count--) {
					if (from in o) {
						o[to] = o[from];
					} else {
						delete o[to];
					}
					from += dir;
					to += dir;
				}
				return o;
			},
			flat: function (depth) {
				var o = toObject(this, "Array.prototype.flat");
				return flattenInto([], o, depth === undefined ? 1 : toInteger(depth));
			},
			flatMap: function (fn, thisArg) {
				var o = toObject(this, "Array.prototype.flatMap");
				callable(fn);
				var out = [];
				var len = toLength(o.length);
				for (var i = 0; i < len; i++) {
					if (i in o) {
						var r = fn.call(thisArg, o[i], i, o);
						if (Array.isArray(r)) {
							flattenInto(out, r, 0);
						} else {
							out.push(r);
						}
					}
				}
				return out;
			},
			at: function (index) {
				var o = toObject(this, "Array.prototype.at");
				var len = toLength(o.length);
				var k = toInteger(index);
				if (k < 0) {
					k += len;
				}
				return k < 0 || k >= len ? undefined : o[k];
			},
			keys: function () {
				return arrayIterator(toObject(this, "Array.prototype.keys"), "keys");
			},
			values: function () {
				return arrayIterator(toObject(this, "Array.prototype.values"), "values");
			},
			entries: function () {
				return arrayIterator(toObject(this, "Array.prototype.entries"), "entries");
			},
			toReversed: function () {
				return copyOf(toObject(this, "Array.prototype.toReversed")).reverse();
			},
			toSorted: function (compare) {
				if (compare !== undefined) {
					callable(compare);
				}
				return copyOf(toObject(this, "Array.prototype.toSorted")).sort(compare);
			},
			toSpliced: function () {
				var out = copyOf(toObject(this, "Array.prototype.toSpliced"));
				AP.splice.apply(out, arguments);
				return out;
			},
			"with": function (index, value) {
				var out = copyOf(toObject(this, "Array.prototype.with"));
				var k = toInteger(index);
				if (k < 0) {
					k += out.length;
				}
				if (k < 0 || k >= out.length) {
					throw new RangeError("Invalid index : " + index);
				}
				out[k] = value;
				return out;
			}
		});

		/*
			Otto sorts with a quicksort, which is not stable: items the compare
			function calls equal can come out in a different order. Since
			ECMAScript 2019 sort must keep them in order. Go sorts instead
			(native.stableSort), with a stable merge sort that also makes fewer
			calls of the compare function. It reads and writes the array itself
			and gives up, returning true, when it meets a hole or undefined;
			sortSparse then collects the other items, has Go sort those, and
			puts undefined values at the end and holes after them. Default
			order compares the strings by UTF-16 code units, as browsers do.

			Go cannot hand back what a compare function threw, only that it
			threw. It then returns the message and the two items it was
			comparing, untouched the array, and the compare function is called
			once more on them here, so that the script gets the very same
			exception.
		*/
		function sortSparse(o, len, compare) {
			var items = [];
			var keys = compare ? undefined : [];
			var undefinedCount = 0;
			var i;
			for (i = 0; i < len; i++) {
				if (i in o) {
					var v = o[i];
					if (v === undefined) {
						undefinedCount++;
					} else {
						items.push(v);
						if (keys) {
							keys.push(String(v));
						}
					}
				}
			}
			var failed = native.stableSort(items, items.length, compare, keys);
			if (failed !== undefined) {
				return failed;
			}
			for (i = 0; i < items.length; i++) {
				o[i] = items[i];
			}
			for (var defined = i + undefinedCount; i < defined; i++) {
				o[i] = undefined;
			}
			for (; i < len; i++) {
				delete o[i];
			}
		}

		replace(AP, {
			sort: function (compare) {
				if (compare !== undefined) {
					callable(compare);
				}
				var o = toObject(this, "Array.prototype.sort");
				var len = toLength(o.length);
				var failed = native.stableSort(o, len, compare);
				if (failed === true) {
					failed = sortSparse(o, len, compare);
				}
				if (failed !== undefined) {
					compare(failed[1], failed[2]);
					throw new Error(failed[0]);
				}
				return o;
			}
		});

		/*
			Object
		*/

		add(Object, {
			assign: function (target) {
				var to = toObject(target, "Object.assign");
				for (var a = 1; a < arguments.length; a++) {
					var src = arguments[a];
					if (src !== null && src !== undefined) {
						var from = Object(src);
						var keys = Object.keys(from);
						for (var k = 0; k < keys.length; k++) {
							to[keys[k]] = from[keys[k]];
						}
					}
				}
				return to;
			},
			entries: function (obj) {
				var o = toObject(obj, "Object.entries");
				return Object.keys(o).map(function (k) {
					return [k, o[k]];
				});
			},
			values: function (obj) {
				var o = toObject(obj, "Object.values");
				return Object.keys(o).map(function (k) {
					return o[k];
				});
			},
			fromEntries: function (iterable) {
				var out = {};
				forOf(iterable, function (entry) {
					if (!isObject(entry)) {
						throw new TypeError("Iterator value " + entry + " is not an entry object");
					}
					out[entry[0]] = entry[1];
				}, false);
				return out;
			},
			is: function (a, b) {
				if (a === b) {
					return a !== 0 || 1 / a === 1 / b;
				}
				return a !== a && b !== b;
			},
			hasOwn: function (obj, key) {
				return hasOwn.call(toObject(obj, "Object.hasOwn"), key);
			},
			getOwnPropertyDescriptors: function (obj) {
				var o = toObject(obj, "Object.getOwnPropertyDescriptors");
				var out = {};
				var names = Object.getOwnPropertyNames(o);
				for (var i = 0; i < names.length; i++) {
					out[names[i]] = Object.getOwnPropertyDescriptor(o, names[i]);
				}
				return out;
			},
			groupBy: function (items, fn) {
				callable(fn);
				var out = Object.create(null);
				var i = 0;
				forOf(items, function (v) {
					var k = fn(v, i++);
					if (hasOwn.call(out, k)) {
						out[k].push(v);
					} else {
						out[k] = [v];
					}
				}, false);
				return out;
			}
		});

		/*
			String
		*/

		function escapeRegExp(s) {
			return s.replace(/[\\^$.*+?()[\]{}|\/-]/g, "\\$&");
		}

		add(SP, {
			includes: function (search, position) {
				if (isRegExp(search)) {
					throw new TypeError("First argument to String.prototype.includes must not be a regular expression");
				}
				return String(toObject(this, "String.prototype.includes")).indexOf(search, position) !== -1;
			},
			endsWith: native.endsWith,
			repeat: native.repeat,
			padStart: native.padStart,
			padEnd: native.padEnd,
			codePointAt: native.codePointAt,
			normalize: native.normalize,
			at: function (index) {
				var s = String(toObject(this, "String.prototype.at"));
				var len = s.length;
				var k = toInteger(index);
				if (k < 0) {
					k += len;
				}
				return k < 0 || k >= len ? undefined : s.charAt(k);
			},
			replaceAll: function (search, replacement) {
				var s = String(toObject(this, "String.prototype.replaceAll"));
				if (isRegExp(search)) {
					if (!search.global) {
						throw new TypeError("replaceAll must be called with a global RegExp");
					}
					return s.replace(search, replacement);
				}
				search = String(search);
				if (typeof replacement !== "function") {
					replacement = String(replacement);
					if (search !== "" && replacement.indexOf("$") === -1) {
						//Nothing to substitute: split and join is one pass in Go
						return s.split(search).join(replacement);
					}
				}
				return s.replace(new RegExp(escapeRegExp(search), "g"), replacement);
			},
			/*
				matchAll collects the matches with replace(), whose callback gets
				each match, its groups and its position counted in UTF-16 units,
				and hands them out through an iterator. Unlike the standard it
				always starts at the beginning of the string, not at the
				expression's lastIndex: Otto counts lastIndex in bytes.
			*/
			matchAll: function (regexp) {
				var s = String(toObject(this, "String.prototype.matchAll"));
				var re;
				if (isRegExp(regexp)) {
					if (!regexp.global) {
						throw new TypeError("String.prototype.matchAll called with a non-global RegExp argument");
					}
					re = new RegExp(regexp.source, "g" + (regexp.ignoreCase ? "i" : "") + (regexp.multiline ? "m" : ""));
				} else {
					re = new RegExp(regexp === undefined ? "(?:)" : regexp, "g");
				}
				var matches = [];
				s.replace(re, function () {
					var n = arguments.length;
					var m = AP.slice.call(arguments, 0, n - 2);
					m.index = arguments[n - 2];
					m.input = s;
					matches.push(m);
					return arguments[0];
				});
				return arrayIterator(matches, "values");
			}
		});

		//Otto has startsWith, but it ignores the position: "abc".startsWith("c", 2) was false
		replace(SP, { startsWith: native.startsWith });

		add(String, {
			fromCodePoint: function () {
				var units = [];
				for (var i = 0; i < arguments.length; i++) {
					var cp = Number(arguments[i]);
					if (cp !== toInteger(cp) || cp < 0 || cp > 0x10FFFF) {
						throw new RangeError("Invalid code point " + arguments[i]);
					}
					if (cp < 0x10000) {
						units.push(cp);
					} else {
						cp -= 0x10000;
						units.push(0xD800 + Math.floor(cp / 0x400), 0xDC00 + cp % 0x400);
					}
				}
				//One call: a surrogate pair made by two separate calls does not join up in Otto
				return String.fromCharCode.apply(null, units);
			}
		});

		/*
			Number
		*/

		var constants = { EPSILON: Math.pow(2, -52), MAX_SAFE_INTEGER: MAX_SAFE_INTEGER, MIN_SAFE_INTEGER: -MAX_SAFE_INTEGER };
		for (var c in constants) {
			if (!(c in Number)) {
				Object.defineProperty(Number, c, { value: constants[c] });
			}
		}

		add(Number, {
			isFinite: function (v) {
				return typeof v === "number" && isFinite(v);
			},
			isInteger: function (v) {
				return typeof v === "number" && isFinite(v) && Math.floor(v) === v;
			},
			isSafeInteger: function (v) {
				return typeof v === "number" && isFinite(v) && Math.floor(v) === v && Math.abs(v) <= MAX_SAFE_INTEGER;
			},
			parseFloat: parseFloat,
			parseInt: parseInt
		});

		//Otto's Number.isNaN converts its argument: Number.isNaN("x") was true
		replace(Number, {
			isNaN: function (v) {
				return typeof v === "number" && v !== v;
			}
		});

		/*
			Math (Otto has the ES2015 functions of Go's math package: log2,
			log1p, expm1, cbrt and the hyperbolic ones)
		*/

		add(Math, {
			sign: function (x) {
				x = +x;
				return x > 0 ? 1 : x < 0 ? -1 : x;
			},
			clz32: function (x) {
				x = x >>> 0;
				if (x === 0) {
					return 32;
				}
				var n = 0;
				while (!(x & 0x80000000)) {
					x = (x << 1) >>> 0;
					n++;
				}
				return n;
			},
			imul: function (a, b) {
				var ah = (a >>> 16) & 0xffff;
				var al = a & 0xffff;
				var bh = (b >>> 16) & 0xffff;
				var bl = b & 0xffff;
				return (al * bl + (((ah * bl + al * bh) << 16) >>> 0)) | 0;
			},
			hypot: native.hypot,
			fround: native.fround
		});

		//Otto's log10 is Go's math.Log10, which gives 14.999999999999998 for 1e15
		replace(Math, { log10: native.log10 });

		/*
			Map, Set, WeakMap and WeakSet

			Entries live in a doubly linked list in insertion order, found
			through a dictionary keyed by keyOf(key). Objects get a number
			from Go (native.objectId), so object keys are found as quickly as
			strings. A deleted entry keeps its links, so an iterator or a
			forEach standing on it can walk back to the last live entry and
			go on from there (the scheme core-js uses).

			WeakMap and WeakSet only take object keys, as in JavaScript, but
			hold them strongly: entries last until the script ends, which in
			AGI is soon.

			The four are built the first time a script reads one of their
			names (lazyGlobal): they are about forty functions, which would
			otherwise be created in every VM, used or not.
		*/

		function installCollections() {
			function keyOf(k) {
				switch (typeof k) {
				case "string":
					return "s" + k;
				case "number":
					//NaN matches NaN, and -0 matches +0
					return k !== k ? "N" : "n" + (k === 0 ? 0 : k);
				case "boolean":
					return k ? "t" : "f";
				case "undefined":
					return "u";
				}
				return k === null ? "l" : "o" + native.objectId(k);
			}

			function stateOf(obj, kind, method) {
				var s = isObject(obj) ? obj["@@state"] : undefined;
				if (!s || s.kind !== kind) {
					throw new TypeError("Method " + kind + ".prototype." + method + " called on incompatible receiver");
				}
				return s;
			}

			function setEntry(s, k, v) {
				var key = keyOf(k);
				var e = s.index[key];
				if (e) {
					e.value = v;
					return;
				}
				e = { key: k === 0 ? 0 : k, value: v, previous: s.last, next: undefined, removed: false };
				s.index[key] = e;
				if (s.last) {
					s.last.next = e;
				} else {
					s.first = e;
				}
				s.last = e;
				s.size++;
			}

			function deleteEntry(s, k) {
				var key = keyOf(k);
				var e = s.index[key];
				if (!e) {
					return false;
				}
				delete s.index[key];
				e.removed = true;
				if (e.previous) {
					e.previous.next = e.next;
				} else {
					s.first = e.next;
				}
				if (e.next) {
					e.next.previous = e.previous;
				} else {
					s.last = e.previous;
				}
				s.size--;
				return true;
			}

			function clearEntries(s) {
				for (var e = s.first; e; e = e.next) {
					e.removed = true;
					if (e.previous) {
						e.previous = e.previous.next = undefined;
					}
				}
				s.index = Object.create(null);
				s.first = s.last = undefined;
				s.size = 0;
			}

			// following is the live entry after e, or the first one: e may
			// have been deleted since it was visited
			function following(s, e) {
				while (e && e.removed) {
					e = e.previous;
				}
				return e ? e.next : s.first;
			}

			function forEachEntry(s, fn, thisArg, self) {
				callable(fn);
				for (var e = s.first; e; e = following(s, e)) {
					fn.call(thisArg, e.value, e.key, self);
				}
			}

			function entryIterator(s, kind) {
				var last;
				var done = false;
				return new Iterator(function () {
					var e = done ? undefined : following(s, last);
					if (!e) {
						done = true;
						last = undefined;
						return result(undefined, true);
					}
					last = e;
					return result(kind === "keys" ? e.key : kind === "values" ? e.value : [e.key, e.value], false);
				});
			}

			function construct(self, ctor, kind) {
				if (!(self instanceof ctor) || hasOwn.call(self, "@@state")) {
					throw new TypeError("Constructor " + kind + " requires 'new'");
				}
				Object.defineProperty(self, "@@state", {
					value: { kind: kind, index: Object.create(null), first: undefined, last: undefined, size: 0 }
				});
			}

			function addEntries(target, iterable, set) {
				if (iterable !== null && iterable !== undefined) {
					forOf(iterable, function (entry) {
						if (!isObject(entry)) {
							throw new TypeError("Iterator value " + entry + " is not an entry object");
						}
						set.call(target, entry[0], entry[1]);
					}, false);
				}
			}

			function addValues(target, iterable, addFn) {
				if (iterable !== null && iterable !== undefined) {
					forOf(iterable, function (v) {
						addFn.call(target, v);
					}, false);
				}
			}

			function Map(iterable) {
				construct(this, Map, "Map");
				addEntries(this, iterable, callable(this.set));
			}
			add(Map.prototype, {
				get: function (k) {
					var e = stateOf(this, "Map", "get").index[keyOf(k)];
					return e ? e.value : undefined;
				},
				set: function (k, v) {
					setEntry(stateOf(this, "Map", "set"), k, v);
					return this;
				},
				has: function (k) {
					return keyOf(k) in stateOf(this, "Map", "has").index;
				},
				"delete": function (k) {
					return deleteEntry(stateOf(this, "Map", "delete"), k);
				},
				clear: function () {
					clearEntries(stateOf(this, "Map", "clear"));
				},
				forEach: function (fn, thisArg) {
					forEachEntry(stateOf(this, "Map", "forEach"), fn, thisArg, this);
				},
				keys: function () {
					return entryIterator(stateOf(this, "Map", "keys"), "keys");
				},
				values: function () {
					return entryIterator(stateOf(this, "Map", "values"), "values");
				},
				entries: function () {
					return entryIterator(stateOf(this, "Map", "entries"), "entries");
				}
			});
			add(Map.prototype, { "@@iterator": Map.prototype.entries });
			Object.defineProperty(Map.prototype, "size", {
				get: function () {
					return stateOf(this, "Map", "size").size;
				},
				configurable: true
			});
			add(Map, {
				groupBy: function (items, fn) {
					callable(fn);
					var out = new Map();
					var i = 0;
					forOf(items, function (v) {
						var k = fn(v, i++);
						if (out.has(k)) {
							out.get(k).push(v);
						} else {
							out.set(k, [v]);
						}
					}, false);
					return out;
				}
			});

			function Set(iterable) {
				construct(this, Set, "Set");
				addValues(this, iterable, callable(this.add));
			}
			add(Set.prototype, {
				add: function (v) {
					setEntry(stateOf(this, "Set", "add"), v, v === 0 ? 0 : v);
					return this;
				},
				has: function (v) {
					return keyOf(v) in stateOf(this, "Set", "has").index;
				},
				"delete": function (v) {
					return deleteEntry(stateOf(this, "Set", "delete"), v);
				},
				clear: function () {
					clearEntries(stateOf(this, "Set", "clear"));
				},
				forEach: function (fn, thisArg) {
					forEachEntry(stateOf(this, "Set", "forEach"), fn, thisArg, this);
				},
				values: function () {
					return entryIterator(stateOf(this, "Set", "values"), "values");
				},
				entries: function () {
					return entryIterator(stateOf(this, "Set", "entries"), "entries");
				}
			});
			add(Set.prototype, { keys: Set.prototype.values, "@@iterator": Set.prototype.values });
			Object.defineProperty(Set.prototype, "size", {
				get: function () {
					return stateOf(this, "Set", "size").size;
				},
				configurable: true
			});

			function weakKey(k, what) {
				if (!isObject(k)) {
					throw new TypeError("Invalid value used " + what);
				}
				return keyOf(k);
			}

			function WeakMap(iterable) {
				construct(this, WeakMap, "WeakMap");
				addEntries(this, iterable, callable(this.set));
			}
			add(WeakMap.prototype, {
				get: function (k) {
					var index = stateOf(this, "WeakMap", "get").index;
					var e = isObject(k) ? index[keyOf(k)] : undefined;
					return e ? e.value : undefined;
				},
				set: function (k, v) {
					var index = stateOf(this, "WeakMap", "set").index;
					index[weakKey(k, "as weak map key")] = { value: v };
					return this;
				},
				has: function (k) {
					var index = stateOf(this, "WeakMap", "has").index;
					return isObject(k) && keyOf(k) in index;
				},
				"delete": function (k) {
					var index = stateOf(this, "WeakMap", "delete").index;
					if (!isObject(k) || !(keyOf(k) in index)) {
						return false;
					}
					delete index[keyOf(k)];
					return true;
				}
			});

			function WeakSet(iterable) {
				construct(this, WeakSet, "WeakSet");
				addValues(this, iterable, callable(this.add));
			}
			add(WeakSet.prototype, {
				add: function (v) {
					var index = stateOf(this, "WeakSet", "add").index;
					index[weakKey(v, "in weak set")] = true;
					return this;
				},
				has: function (v) {
					var index = stateOf(this, "WeakSet", "has").index;
					return isObject(v) && keyOf(v) in index;
				},
				"delete": function (v) {
					var index = stateOf(this, "WeakSet", "delete").index;
					if (!isObject(v) || !(keyOf(v) in index)) {
						return false;
					}
					delete index[keyOf(v)];
					return true;
				}
			});

			//Only names still waiting: a script may have assigned its own already
			var built = { Map: Map, Set: Set, WeakMap: WeakMap, WeakSet: WeakSet };
			for (var name in built) {
				var current = Object.getOwnPropertyDescriptor(global, name);
				if (current && current.get) {
					replace(global, (function (o) {
						o[name] = built[name];
						return o;
					})({}));
				}
			}
		}

		// lazyGlobal puts an accessor on the global object that builds the
		// collections when name is first read. Assigning to name replaces the
		// accessor, as it would replace a plain global.
		function lazyGlobal(name) {
			if (name in global) {
				return;
			}
			Object.defineProperty(global, name, {
				get: function () {
					installCollections();
					return global[name];
				},
				set: function (value) {
					Object.defineProperty(global, name, { value: value, writable: true, enumerable: false, configurable: true });
				},
				enumerable: false,
				configurable: true
			});
		}
		lazyGlobal("Map");
		lazyGlobal("Set");
		lazyGlobal("WeakMap");
		lazyGlobal("WeakSet");
	};
})(this)
