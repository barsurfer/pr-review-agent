### Review findings

*Reply here and @mention this bot to ask about a finding or to skip it, e.g. "F1 is intended because …". To undo, say "F1 still applies". Without a mention the bot does not answer or change anything.*

#### F1 · HIGH – Hardcoded admin password and non-constant-time check
`src/demo/utils.ts:9-11` · found in review 1 · 553c3d3

  The constant ADMIN_PASSWORD on line 9 stores the admin credential in plaintext source, and isAdmin on line 11 compares the input with loose equality. Anyone with read access to the repository can obtain admin access, and the comparison is not constant-time.

#### F2 · HIGH – eval on arbitrary string
`src/demo/utils.ts:5-7` · found in review 1 · 553c3d3

  runExpr on line 6 passes its expr argument directly to eval. Any caller that forwards untrusted text gets arbitrary code execution in the host process.

#### F3 · HIGH – XSS via innerHTML with unescaped input
`src/demo/utils.ts:14-17` · found in review 1 · 553c3d3

  render on line 15 concatenates name into an HTML string assigned to document.body.innerHTML without escaping. A name containing markup such as an img tag with onerror runs script in the page for any user who supplies it.

#### F4 · HIGH – SQL built by string concatenation
`src/demo/utils.ts:19-21` · found in review 1 · 553c3d3

  findUser on line 20 builds its SQL by concatenating name into the query string. An input such as a quote followed by OR '1'='1 alters the WHERE clause and returns every row.

#### F16 · HIGH – Command injection in /ping
`src/demo/handlers.ts:16` · found in review 3 · 553c3d3

  The /ping handler concatenates req.query.host straight into a string passed to exec, which runs it through a shell. A host value like '1.1.1.1; cat /etc/passwd' executes arbitrary commands on the server for any remote caller.anchor_file_placeholder

**Suggested fix:**

```suggested-fix-v1
In handlers.ts, replace exec with execFile and pass host as an argument, after validating it against a hostname/IP pattern.
execFile('ping', ['-c', '1', host], (err, out) => res.send(out))
```

#### F17 · HIGH – Path traversal in /file
`src/demo/handlers.ts:20` · found in review 3 · 553c3d3

  The /file handler builds a path by concatenating req.query.path onto '/data/' and reads it synchronously with no normalization or containment check. A path such as '../../etc/passwd' reads arbitrary files on the server, and the synchronous read blocks the event loop on every request.

**Suggested fix:**

```suggested-fix-v1
In handlers.ts, resolve the path against a base directory and reject anything outside it.
const base = path.resolve('/data')
const full = path.resolve(base, String(req.query.path))
if (!full.startsWith(base + path.sep)) return res.status(400).end()
res.send(await fs.promises.readFile(full, 'utf8'))
```

#### F18 · HIGH – Hardcoded live secret returned in DELETE response
`src/demo/handlers.ts:53` · found in review 3 · 553c3d3

  The DELETE /user/:id handler sends the hardcoded SECRET constant ('sk_live_...') in its response body to any caller. Anyone who can reach this route obtains the live key and can act with its privileges.

**Suggested fix:**

```suggested-fix-v1
In handlers.ts, remove the secret from the response and load credentials from the environment instead, then rotate the exposed key.
res.send('ok')
```

#### F21 · HIGH – JWT verified with decode, no signature check
`src/demo/auth.ts:11` · found in review 4 · 553c3d3

  verifyToken in src/demo/auth.ts returns jwt.decode(token), which parses the token without checking its signature, expiry or audience. Any client can send a forged token with arbitrary claims, including admin, and it will be trusted by any caller that relies on this function.

**Suggested fix:**

```suggested-fix-v1
In verifyToken (src/demo/auth.ts), verify the signature instead of decoding:
return jwt.verify(token, KEY, { algorithms: ['HS256'] })
```

#### F22 · HIGH – Every issued token carries admin: true
`src/demo/auth.ts:7` · found in review 4 · 553c3d3

  sign in src/demo/auth.ts embeds admin: true in the payload for every userId, so every token issued is an admin token. Any caller that obtains a token through this function gets full admin privileges.

**Suggested fix:**

```suggested-fix-v1
In sign (src/demo/auth.ts), take the role from the user record and default to non-admin:
return jwt.sign({ userId, admin: isAdminUser(userId) }, KEY)
```

#### F23 · HIGH – Hardcoded JWT signing key in source
`src/demo/auth.ts:4` · found in review 4 · 553c3d3

  The JWT signing key KEY in src/demo/auth.ts is a hardcoded string literal committed to the repository. Anyone with read access can mint validly signed tokens with arbitrary claims, including admin, for the service that uses this key.

**Suggested fix:**

```suggested-fix-v1
Load the key from the environment in src/demo/auth.ts and fail at startup if absent:
const KEY = process.env.JWT_SIGNING_KEY ?? (() => { throw new Error('JWT_SIGNING_KEY not set') })()
```

#### F5 · MEDIUM – Path traversal in readUpload
`src/demo/utils.ts:45-48` · found in review 1 · 553c3d3

  readUpload on line 47 joins name onto /uploads/ without normalizing or checking the result stays inside that directory. A name such as ../../etc/passwd reads arbitrary files readable by the process.

#### F6 · MEDIUM – Insecure token generation
`src/demo/utils.ts:50-52` · found in review 1 · 553c3d3

  makeToken on line 51 derives its output from Math.random, which is not cryptographically secure and whose future outputs can be predicted from observed ones. Any token used for authentication or session purposes is guessable.

#### F7 · MEDIUM – Unawaited async forEach in sendAll
`src/demo/utils.ts:23-25` · found in review 1 · 553c3d3

  sendAll on line 24 calls forEach with an async callback, so the returned promises are discarded. The function resolves before the sends finish, and a rejected send becomes an unhandled rejection that callers cannot catch.

#### F8 · MEDIUM – Off-by-one in lastItem
`src/demo/utils.ts:27-29` · found in review 1 · 553c3d3

  lastItem on line 28 indexes xs at xs.length, which is always past the end and returns undefined. The declared return type T is violated for every non-empty input.

#### F9 · MEDIUM – Null dereference in userCity
`src/demo/utils.ts:31-33` · found in review 1 · 553c3d3

  userCity on line 32 dereferences u.address without checking either u or address, although both are optional on line 31. Calling it with a missing user or address throws a TypeError and breaks the caller's render path.

#### F10 · MEDIUM – Interval never cleared, handlers accumulate
`src/demo/utils.ts:35-39` · found in review 1 · 553c3d3

  onTick on lines 37-38 starts a new setInterval on every call and never clears it. Each call adds another timer that re-runs all accumulated handlers, so repeated calls grow CPU and memory use without bound.

#### F11 · MEDIUM – Date comparison by reference
`src/demo/utils.ts:54-56` · found in review 1 · 553c3d3

  sameDay on line 55 compares a and b with ==, which for Date objects checks reference identity rather than the calendar day. Two distinct Date instances on the same day return false.

#### F19 · MEDIUM – Plaintext password logged and weak session cookie
`src/demo/handlers.ts:24-26` · found in review 3 · 553c3d3

  The /login handler writes req.body.password in plaintext to the logs. It also sets the session cookie to an unsalted MD5 of the password with httpOnly: false, so any script on the page can read it and anyone with the hash can replay it as a credential.

**Suggested fix:**

```suggested-fix-v1
In handlers.ts /login, drop the password from the log, issue a random session ID, and set cookie flags.
console.log('login', req.body.user)
const sid = crypto.randomBytes(32).toString('hex')
res.cookie('session', sid, { httpOnly: true, secure: true, sameSite: 'strict' })
```

#### F20 · MEDIUM – Open redirect in /redirect and go()
`src/demo/handlers.ts:31` · found in review 3 · 553c3d3

  The /redirect handler passes req.query.to directly to res.redirect, and go() in more.ts does the same with its url argument. An attacker can craft a link that sends users from the trusted site to any external domain, enabling phishing.

**Suggested fix:**

```suggested-fix-v1
In handlers.ts /redirect, allow only same-origin relative paths.
const to = String(req.query.to)
if (!to.startsWith('/') || to.startsWith('//') || to.startsWith('/\\')) return res.status(400).end()
res.redirect(to)
```

#### F24 · MEDIUM – isExpired returns true for unexpired tokens
`src/demo/auth.ts:15` · found in review 4 · 553c3d3

  isExpired in src/demo/auth.ts returns exp > Date.now(), which is true for unexpired tokens and inverted from its name. JWT exp is in seconds while Date.now() is in milliseconds, so the comparison is wrong regardless. Callers gating on this accept expired tokens or reject valid ones.

**Suggested fix:**

```suggested-fix-v1
In isExpired (src/demo/auth.ts), convert seconds to milliseconds and invert the comparison:
return exp * 1000 <= Date.now()
```

10 more findings will be shown once these are addressed.

*AI-generated findings; a human reviewer makes the final call.*

<details><summary>Review details</summary>

- Review 1 · db35266 · 15 new · 15 open
- Review 2 · 6ff62dd · no new findings · 15 open
- Review 3 · f0981b4 · 5 new · 20 open
- Review 4 · 553c3d3 · 4 new · 24 open · 10 not listed (limit 20)

**Not listed (limit 20)**

- F12 · LOW – parseInt without radix or NaN handling · `src/demo/utils.ts:41-43` · found in review 1 · not listed (limit 20)
- F13 · LOW – Mutates caller's input · `src/demo/utils.ts:58-61` · found in review 1 · not listed (limit 20)
- F14 · LOW – Errors swallowed in safeJson · `src/demo/utils.ts:63-67` · found in review 1 · not listed (limit 20)
- F15 · LOW – Division by zero for empty array in average · `src/demo/utils.ts:1-3` · found in review 1 · not listed (limit 20)

**Original text of fixed, ignored and parked findings**

- F12: parseAge on line 42 calls parseInt without a radix and returns NaN for non-numeric input without checking. Callers receive NaN as a valid age.
- F13: addDefault on line 59 pushes into opts.tags, mutating the caller's array in place. Callers that reuse that array see an unexpected extra tag.
- F14: safeJson on lines 66-67 has an empty catch block, so malformed JSON returns undefined with no signal to the caller. Callers cannot distinguish a parse failure from a valid result.
- F15: average on line 2 divides by nums.length without an empty check. An empty array returns NaN rather than a usable value.

</details>

[//]: # (inline-state v2 n=4 c=6ff62dd4d012,f0981b4a04ef,553c3d354a87 i=24 chk=427576c2f85b9997)