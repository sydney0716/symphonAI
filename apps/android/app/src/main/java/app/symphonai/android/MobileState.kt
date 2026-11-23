package app.symphonai.android

import android.content.Context
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

internal data class WorkspaceTree(val workspace: Workspace, val conversations: List<Conversation>)
internal enum class Connection { CONNECTED, RECONNECTING, OFFLINE }

internal class MobileState(context: Context, private val scope: CoroutineScope) {
    private val prefs = context.getSharedPreferences("symphonai", Context.MODE_PRIVATE)
    internal val keys = DeviceKeys(context)
    var address by mutableStateOf(prefs.getString("server", "").orEmpty()); private set
    var alias by mutableStateOf(prefs.getString("key", null)); private set
    var computerInfo by mutableStateOf<Info?>(null); private set
    private val decisions = mutableStateMapOf<String, List<Decision>>()
    val answers = mutableStateMapOf<String, AnswerState>()
    var answerNotice by mutableStateOf<String?>(null); private set
    var agentSnapshot by mutableStateOf<Agents?>(null); private set
    private var agentRoute: Route? = null
    val previews = mutableStateMapOf<String, List<Preview>>()
    var previewLoading by mutableStateOf(false); private set
    private var previewComputer: String? = null
    val waiting get() = decisions.flatMap { (computer, values) -> values.map { Pending(computer, it) } }
        .filter { answers[it.key]?.error != "Answered on the Mac" }.sortedByDescending { it.decision.time }
    val trees = mutableStateMapOf<String, List<WorkspaceTree>>()
    var route by mutableStateOf(prefs.getString("last-conversation", null)?.let { wire.decodeFromStringOrNull<Route>(it) }); private set
    var transcript by mutableStateOf<Transcript?>(null); private set
    var loadingOlder by mutableStateOf(false); private set
    var connection by mutableStateOf(Connection.OFFLINE); private set
    var error by mutableStateOf<String?>(null); private set
    var settingsError by mutableStateOf<String?>(null); private set
    var setupBusy by mutableStateOf(false); private set
    var actionBusy by mutableStateOf(false); private set
    var reminder by mutableStateOf(false); private set
    var draft by mutableStateOf(route?.let { prefs.getString(draftKey(it), "") }.orEmpty()); private set

    private var client: MobileApi? = null
    var active by mutableStateOf(false); private set
    private var socket: WebSocket? = null
    private var retry: Job? = null
    private var refresh: Job? = null
    private var selectedLoad: Job? = null
    private var foreground: Job? = null
    private var setupJob: Job? = null
    private var attempts = 0
    private var sequence = prefs.getLong("event-sequence", -1).takeIf { it >= 0 }
    private var refreshAgain = false
    private val collapsed = mutableStateMapOf<String, Boolean>()
    private val shown = mutableMapOf<Route, Transcript>()

    fun isCollapsed(id: String) = collapsed[id] ?: prefs.getBoolean("collapsed:$id", false)
    fun toggle(id: String) {
        val next = !isCollapsed(id)
        collapsed[id] = next
        prefs.edit().putBoolean("collapsed:$id", next).apply()
    }
    fun dismissReminder() { reminder = false }
    fun setForeground(next: Boolean) {
        active = next
        if (next) restart() else {
            setupJob?.cancel()
            disconnect()
        }
    }
    fun onNetworkChanged(available: Boolean) {
        if (!active || alias == null || setupBusy) return
        if (available) restart() else {
            disconnect()
            connection = Connection.OFFLINE
        }
    }
    private fun disconnect() {
        retry?.cancel(); retry = null
        refresh?.cancel(); refresh = null
        selectedLoad?.cancel(); selectedLoad = null
        foreground?.cancel(); foreground = null
        val previous = socket
        socket = null
        previous?.cancel()
        client?.disconnect()
    }
    private fun restart() {
        if (!active || setupBusy || alias == null) return
        disconnect()
        connection = Connection.RECONNECTING
        attempts = 0
        foreground = scope.launch {
            while (active && alias != null && socket == null) {
                try {
                    val device = alias ?: return@launch
                    val source = client ?: withContext(Dispatchers.IO) { MobileApi(serverUrl(address), keys.material(device)) }.also { client = it }
                    socket = source.events(sequence, listener)
                    return@launch
                } catch (cancel: CancellationException) { throw cancel }
                catch (failure: Exception) {
                    settingsError = failureText(failure)
                    connection = Connection.OFFLINE
                    delay(backoff())
                }
            }
        }
    }
    private fun backoff() = (1000L shl attempts++.coerceAtMost(5)).coerceAtMost(30_000L)
    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            scope.launch {
                if (socket !== webSocket || !active) return@launch
                attempts = 0
                connection = Connection.CONNECTED
                settingsError = null
                refreshNow()
            }
        }
        override fun onMessage(webSocket: WebSocket, text: String) {
            val frame = wire.decodeFromStringOrNull<EventFrame>(text) ?: return
            scope.launch {
                if (socket !== webSocket || !active) return@launch
                if (frame.event.type != "resync" && frame.seq <= (sequence ?: -1)) return@launch
                sequence = frame.seq
                prefs.edit().putLong("event-sequence", frame.seq).apply()
                refreshNow()
            }
        }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            scope.launch { lost(webSocket, response?.let { if (it.code == 401) "This device is no longer enrolled." else null } ?: failureText(t)) }
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, null)
            scope.launch { lost(webSocket, if (code == 1008) "This device is no longer enrolled." else null) }
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { scope.launch { lost(webSocket, null) } }
    }
    private fun lost(webSocket: WebSocket, message: String?) {
        if (socket !== webSocket || !active) return
        socket = null
        connection = Connection.RECONNECTING
        if (computerInfo == null) settingsError = message
        retry?.cancel()
        retry = scope.launch {
            delay(backoff())
            if (socket == null && active) socket = client?.events(sequence, listener)
        }
    }

    fun setup(newAddress: String, uri: Uri?, password: CharArray) {
        if (setupBusy) { password.fill('\u0000'); return }
        setupBusy = true
        settingsError = null
        val previousAlias = alias
        setupJob = scope.launch {
            var imported: String? = null
            try {
                val url = serverUrl(newAddress)
                val storedAlias = if (uri == null) previousAlias?.takeIf { url == serverUrl(address) }
                    ?: throw CertificateError("Choose the server’s device certificate.")
                else withContext(Dispatchers.IO) { keys.import(url, uri, password).also { imported = it } }
                val next = withContext(Dispatchers.IO) { MobileApi(url, keys.material(storedAlias)) }
                val info = next.info()
                val changing = address != url.toString()
                disconnect()
                if (changing) resetServerData()
                client = next
                address = url.toString()
                alias = storedAlias
                computerInfo = info
                prefs.edit().putString("server", address).putString("key", storedAlias).apply()
                imported = null
                if (previousAlias != null && previousAlias != storedAlias) clearPreviewCredentials()
                if (previousAlias != storedAlias) withContext(NonCancellable + Dispatchers.IO) { keys.remove(previousAlias) }
                reminder = uri != null
            } catch (cancel: CancellationException) { throw cancel }
            catch (failure: Exception) { settingsError = failureText(failure) }
            finally {
                password.fill('\u0000')
                imported?.let { candidate -> withContext(NonCancellable + Dispatchers.IO) { keys.remove(candidate) } }
                setupBusy = false
                if (settingsError == null) restart()
            }
        }
    }
    fun removeKey() {
        val previous = alias ?: return
        disconnect()
        client = null
        clearPreviewCredentials()
        resetServerData()
        alias = null
        computerInfo = null
        connection = Connection.OFFLINE
        prefs.edit().remove("key").apply()
        scope.launch(Dispatchers.IO) { keys.remove(previous) }
    }
    private fun resetServerData() {
        sequence = null
        trees.clear()
        shown.clear()
        decisions.clear()
        previews.clear()
        answers.clear()
        answerNotice = null
        agentRoute = null
        agentSnapshot = null
        route = null
        transcript = null
        draft = ""
        val changes = prefs.edit().remove("event-sequence").remove("last-conversation")
        for (key in prefs.all.keys) if (key.startsWith("draft:")) changes.remove(key)
        changes.apply()
    }
    private fun refreshNow() {
        val source = client ?: return
        if (refresh?.isActive == true) { refreshAgain = true; return }
        refresh = scope.launch {
            do {
                refreshAgain = false
                try {
                    val info = source.info()
                    if (client !== source || !active) return@launch
                    computerInfo = info
                    coroutineScope {
                        for (computer in info.computers.filter { it.state == "connected" }) launch {
                            safely {
                                val rows = source.workspaces(computer.id)
                                val tree = rows.map { workspace ->
                                    async { WorkspaceTree(workspace, source.conversations(computer.id, workspace.id)) }
                                }.awaitAll()
                                if (client === source) trees[computer.id] = tree
                            }
                        }
                        for (computer in info.computers.filter { it.state == "connected" }) launch {
                            safely { loadDecisions(source, computer.id) }
                            if (computer.id == "ubuntu") loadPreviews(source, computer.id)
                        }
                        route?.let { current -> launch { loadNewest(source, current) } }
                        agentRoute?.let { current -> launch { loadAgents(source, current) } }
                    }
                } catch (cancel: CancellationException) { throw cancel }
                catch (e: Exception) { if (computerInfo == null) settingsError = failureText(e) }
                if (refreshAgain) delay(150)
            } while (refreshAgain && active && client === source)
        }
    }
    fun showPreviews(computer: String?) {
        previewComputer = computer
        val source = client ?: return
        if (computer != null && isOnline(computer)) scope.launch { loadPreviews(source, computer) }
    }
    private suspend fun loadPreviews(source: MobileApi, computer: String) = safely {
        if (previewComputer == computer) previewLoading = true
        try {
            val fresh = source.previews(computer)
            if (client !== source) return@safely
            val current = fresh.mapTo(mutableSetOf()) { it.id }
            val previous = previews[computer].orEmpty().filterNot { it.id in current }.map { it.copy(state = "stopped") }
            previews[computer] = fresh + previous
        } finally { if (previewComputer == computer) previewLoading = false }
    }
    private suspend fun loadDecisions(source: MobileApi, computer: String) {
        val fresh = source.decisions(computer)
        if (client !== source) return
        val ids = fresh.mapTo(mutableSetOf()) { it.id }
        for (old in decisions[computer].orEmpty()) {
            if (old.id in ids) continue
            val key = "$computer:${old.id}"
            val state = answers[key]
            if (state?.sending != true && state?.accepted != true) notifyAnswer()
            answers.remove(key)
        }
        decisions[computer] = fresh
    }
    private fun notifyAnswer() {
        answerNotice = "Answered on the Mac"
        scope.launch {
            delay(3500)
            answerNotice = null
        }
    }
    fun answer(pending: Pending, answer: Answer) {
        val source = client ?: return
        if (!isOnline(pending.computer) || answers[pending.key]?.sending == true) return
        answers[pending.key] = AnswerState(sending = true)
        scope.launch {
            try {
                source.answer(pending.computer, pending.decision.id, answer)
                if (decisions[pending.computer].orEmpty().any { it.id == pending.decision.id }) {
                    answers[pending.key] = AnswerState(accepted = true)
                }
                refreshNow()
            } catch (cancel: CancellationException) {
                answers.remove(pending.key)
                throw cancel
            } catch (failure: Exception) {
                if (failure is ApiError && failure.status == 409) {
                    answers[pending.key] = AnswerState(error = "Answered on the Mac")
                    notifyAnswer()
                    refreshNow()
                } else answers[pending.key] = AnswerState(error = failureText(failure))
            }
        }
    }
    fun showAgents(current: Route?) {
        if (agentRoute == current) return
        agentRoute = current
        agentSnapshot = null
        val source = client ?: return
        if (current != null) scope.launch { loadAgents(source, current) }
    }
    private suspend fun loadAgents(source: MobileApi, current: Route) = safely {
        val snapshot = source.agents(current)
        if (client === source && agentRoute == current) agentSnapshot = snapshot
    }
    private suspend fun loadNewest(source: MobileApi, current: Route) = safely {
        val newest = source.transcript(current)
        if (route != current || client !== source) return@safely
        val older = transcript
        val first = newest.items.firstOrNull()?.time ?: Long.MAX_VALUE
        val anyOlder = older != null && older.items.any { it.time < first }
        val combined = if (anyOlder) newest.copy(items = (older.items.filter { it.time < first } + newest.items).distinctBy { it.id }, before = older.before) else newest
        transcript = combined
        shown[current] = combined
    }
    fun open(next: Route, remember: Boolean = next.parent == null) {
        if (route == next) return
        selectedLoad?.cancel()
        route = next
        transcript = shown[next]
        error = null
        draft = prefs.getString(draftKey(next), "").orEmpty()
        if (remember) prefs.edit().putString("last-conversation", wire.encodeToString(next)).apply()
        client?.let { source -> selectedLoad = scope.launch { loadNewest(source, next) } }
    }
    fun older() {
        val current = route ?: return
        val source = client ?: return
        val before = transcript?.before ?: return
        if (loadingOlder || !isOnline(current.computer)) return
        loadingOlder = true
        scope.launch {
            safely {
                val older = source.transcript(current, before)
                if (route == current && source === client) {
                    transcript = transcript?.let { it.copy(items = (older.items + it.items).distinctBy { item -> item.id }, before = older.before) }
                    transcript?.let { shown[current] = it }
                }
            }
            loadingOlder = false
        }
    }
    fun isOnline(id: String) = connection == Connection.CONNECTED && computerInfo?.computers?.any { it.id == id && it.state == "connected" } == true
    private fun draftKey(route: Route) = "draft:${route.computer}:${route.id}"
    fun editDraft(value: String) {
        val current = route ?: return
        draft = value
        prefs.edit().putString(draftKey(current), value).apply()
    }
    fun send() {
        val current = route ?: return
        val before = draft
        if (current.parent != null || !isOnline(current.computer) || before.isBlank()) return
        action {
            send(current, SendBody(before))
            if (route == current && draft == before) editDraft("")
            refreshNow()
        }
    }
    fun stop() {
        val current = route ?: return
        if (current.parent != null || !isOnline(current.computer)) return
        action { stop(current); refreshNow() }
    }
    fun create(computer: String, workspace: Workspace, text: String, done: () -> Unit) {
        if (!isOnline(computer) || text.isBlank()) return
        action {
            val id = create(computer, SendBody(text, workspace = workspace.id))
            open(Route(computer, id, "New conversation"))
            done()
            refreshNow()
        }
    }
    private fun action(block: suspend MobileApi.() -> Unit) {
        val source = client ?: return
        if (actionBusy) return
        actionBusy = true
        error = null
        scope.launch {
            try { safely { source.block() } }
            finally { actionBusy = false }
        }
    }
    private suspend fun safely(block: suspend () -> Unit) {
        try { block() }
        catch (cancel: CancellationException) { throw cancel }
        catch (failure: Exception) { error = failureText(failure) }
    }
}
