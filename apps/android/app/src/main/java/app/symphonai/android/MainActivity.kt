package app.symphonai.android

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.text.format.DateUtils
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SecondaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val work = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var state: MobileState
    private var pairing by mutableStateOf<PairingLink?>(null)
    private lateinit var network: ConnectivityManager
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(value: Network) = checkNetwork()
        override fun onLost(value: Network) = checkNetwork()
        override fun onCapabilitiesChanged(value: Network, capabilities: NetworkCapabilities) = checkNetwork()
    }
    private var connectedNetwork: Network? = null
    private var observedNetwork = false
    private fun checkNetwork() {
        work.launch {
            val current = network.activeNetwork
            val next = current?.takeIf { network.getNetworkCapabilities(it)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true }
            if (!observedNetwork || next != connectedNetwork) {
                observedNetwork = true
                connectedNetwork = next
                state.onNetworkChanged(next != null)
            }
        }
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        state = MobileState(applicationContext, work)
        network = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        receivePairing(intent)
        setContent { SymphonAITheme(window) { AppScreen(state, pairing, ::offerPairing) { pairing = null } } }
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receivePairing(intent)
    }
    private fun receivePairing(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        intent.dataString?.let(::offerPairing)
        intent.data = null
    }
    private fun offerPairing(raw: String) {
        if (state.setupBusy) return
        pairing = PairingLink.parse(raw)
        if (pairing == null) state.invalidPairingLink()
    }
    override fun onStart() {
        super.onStart()
        observedNetwork = false
        network.registerDefaultNetworkCallback(callback)
        state.setForeground(true)
    }
    override fun onStop() {
        network.unregisterNetworkCallback(callback)
        state.setForeground(false)
        super.onStop()
    }
    override fun onDestroy() { work.cancel(); super.onDestroy() }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun AppScreen(state: MobileState, pairing: PairingLink?, offerPairing: (String) -> Unit, dismissPairing: () -> Unit) {
    var settings by remember { mutableStateOf(false) }
    var create by remember { mutableStateOf<Pair<String, Workspace>?>(null) }
    var preview by remember { mutableStateOf<String?>(null) }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val current = state.route
    LaunchedEffect(state.alias) { if (state.alias != null) settings = false }
    if (pairing != null) AlertDialog(onDismissRequest = dismissPairing,
        title = { Text("Pair with ${pairing.address.host}?") },
        text = { Text(pairing.address.toString().trimEnd('/')) },
        confirmButton = { TextButton(onClick = {
            settings = true
            dismissPairing()
            state.pair(pairing)
        }) { Text("Pair") } },
        dismissButton = { TextButton(onClick = dismissPairing) { Text("Cancel") } })
    val showSettings = settings || state.alias == null
    val previewComputer = preview
    if (!showSettings && previewComputer != null) {
        PreviewScreen(state, previewComputer) { preview = null }
        return
    }
    BackHandler(enabled = settings || current?.parent != null) {
        if (settings) settings = false else current?.parent?.let { parent ->
            val title = state.trees[current.computer].orEmpty().flatMap { it.conversations }.firstOrNull { it.id == parent }?.title ?: "Conversation"
            state.open(Route(current.computer, parent, title))
        }
    }
    ModalNavigationDrawer(drawerState = drawer, gesturesEnabled = !showSettings, drawerContent = {
        ModalDrawerSheet(modifier = Modifier.width(340.dp)) {
            Tree(state, onOpen = { state.open(it); scope.launch { drawer.close() } }, onCreate = { id, workspace ->
                create = id to workspace
                scope.launch { drawer.close() }
            }, onPreview = { id -> preview = id; scope.launch { drawer.close() } })
        }
    }) {
        Scaffold(topBar = {
            TopAppBar(title = { Text(if (showSettings) "Settings" else current?.title ?: "SymphonAI", maxLines = 1) },
                navigationIcon = {
                    if (!showSettings) TextButton(onClick = { scope.launch { drawer.open() } }) { Text("Computers") }
                    else if (state.alias != null) TextButton(onClick = { settings = false }) { Text("Back") }
                }, actions = {
                    if (!showSettings) {
                        if (current?.computer == "ubuntu" && state.previews[current.computer].orEmpty().isNotEmpty()) {
                            TextButton(onClick = { preview = current.computer }) { Text("Preview") }
                        }
                        TextButton(onClick = { settings = true }) { Text("Settings") }
                    }
                })
        }) { padding ->
            Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
                if (showSettings) Settings(state, offerPairing) else {
                    if (state.connection != Connection.CONNECTED) StatusBar(if (state.connection == Connection.OFFLINE) "Offline" else "Reconnecting…")
                    state.answerNotice?.let { StatusBar(it) }
                    if (current == null) Tree(state, { state.open(it) }, { id, workspace -> create = id to workspace }, { preview = it })
                    else key(current) { ConversationTabs(state, current) }
                }
            }
        }
    }
    create?.let { (computer, workspace) ->
        var text by remember(computer, workspace) { mutableStateOf("") }
        AlertDialog(onDismissRequest = { if (!state.actionBusy) create = null }, title = { Text("New conversation in ${workspace.title}") },
            text = { Column { OutlinedTextField(text, { text = it }, label = { Text("Message") }, minLines = 3); state.error?.let { Text(it) } } },
            confirmButton = { TextButton(enabled = text.isNotBlank() && !state.actionBusy && state.isOnline(computer),
                onClick = { state.create(computer, workspace, text) { create = null } }) { Text("Send") } },
            dismissButton = { TextButton(onClick = { create = null }, enabled = !state.actionBusy) { Text("Cancel") } })
    }
}


@Composable internal fun StatusBar(message: String) {
    Surface(color = MaterialTheme.colorScheme.tertiaryContainer, modifier = Modifier.fillMaxWidth()) {
        Text(message, Modifier.padding(horizontal = 16.dp, vertical = 5.dp), style = MaterialTheme.typography.labelMedium)
    }
}

@Composable private fun Settings(state: MobileState, offerPairing: (String) -> Unit) {
    var remove by remember { mutableStateOf(false) }
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result -> result.contents?.let(offerPairing) }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(if (state.alias == null) "Connect to SymphonAI" else "Server and device certificate", style = MaterialTheme.typography.headlineSmall)
        if (state.alias != null) Text(state.address.trimEnd('/'))
        Text("On your Mac, open Settings → Phone access and choose Add device.")
        Button(enabled = !state.setupBusy, onClick = {
            scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("Scan the pairing code shown on your Mac").setBeepEnabled(false))
        }) { Text(if (state.setupBusy) "Pairing…" else if (state.alias == null) "Scan pairing code" else "Scan a new pairing code") }
        state.settingsError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (state.alias != null) TextButton(enabled = !state.setupBusy, onClick = { remove = true }) { Text("Remove certificate") }
        if (remove) AlertDialog(onDismissRequest = { remove = false }, title = { Text("Remove this certificate?") },
            text = { Text("Scan a new pairing code to reconnect.") },
            confirmButton = { TextButton(onClick = { remove = false; state.removeKey() }) { Text("Remove") } },
            dismissButton = { TextButton(onClick = { remove = false }) { Text("Cancel") } })
        Text("App ${BuildConfig.VERSION_NAME}")
        state.computerInfo?.let { Text("Server ${it.serverVersion} · API ${it.apiVersion}") }
    }
}

@Composable private fun Tree(state: MobileState, onOpen: (Route) -> Unit, onCreate: (String, Workspace) -> Unit, onPreview: (String) -> Unit) {
    val computers = state.computerInfo?.computers.orEmpty()
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        if (state.waiting.isNotEmpty()) {
            item { Text("Waiting", Modifier.padding(top = 16.dp, bottom = 4.dp), style = MaterialTheme.typography.titleMedium) }
            items(state.waiting, key = { "waiting:${it.key}" }) { pending ->
                val owner = computers.firstOrNull { it.id == pending.computer }
                Column(Modifier.fillMaxWidth().clickable(enabled = state.isOnline(pending.computer)) {
                    onOpen(Route(pending.computer, pending.decision.session, pending.decision.conversation))
                }.padding(vertical = 8.dp)) {
                    Text(pending.decision.title, style = MaterialTheme.typography.bodyMedium)
                    Text("${owner?.title ?: pending.computer} · ${pending.decision.conversation}", style = MaterialTheme.typography.labelSmall)
                }
            }
            item { HorizontalDivider() }
        }
        if (computers.isEmpty()) item { Text("Loading computers…", Modifier.padding(vertical = 16.dp)) }
        computers.forEach { computer ->
            item(key = "computer:${computer.id}") {
                val status = if (state.connection == Connection.OFFLINE) "offline" else if (state.connection == Connection.RECONNECTING) "reconnecting" else computer.state
                Row(Modifier.fillMaxWidth().clickable { state.toggle(computer.id) }.padding(vertical = 13.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(9.dp).background(when (status) { "connected" -> Color(0xFF2A8A63); "reconnecting" -> Color(0xFFAE7114); else -> Color.Gray }, CircleShape)
                        .semantics { contentDescription = status })
                    Text(computer.title, Modifier.padding(horizontal = 10.dp).weight(1f), style = MaterialTheme.typography.titleMedium)
                    Text(if (state.isCollapsed(computer.id)) "Show" else "Hide", style = MaterialTheme.typography.labelMedium)
                    if (computer.id == "ubuntu") {
                        var menu by remember { mutableStateOf(false) }
                        Box {
                            TextButton(onClick = { menu = true }) { Text("More") }
                            DropdownMenu(menu, { menu = false }) {
                                DropdownMenuItem({ Text("Preview") }, { menu = false; onPreview(computer.id) })
                            }
                        }
                    }
                }
            }
            if (!state.isCollapsed(computer.id)) state.trees[computer.id].orEmpty().forEach { tree ->
                item(key = "workspace:${computer.id}:${tree.workspace.id}") {
                    var menu by remember { mutableStateOf(false) }
                    Row(Modifier.padding(start = 12.dp).fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(tree.workspace.title, Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
                        Box {
                            TextButton(enabled = state.isOnline(computer.id), onClick = { menu = true }) { Text("More") }
                            DropdownMenu(menu, { menu = false }) {
                                DropdownMenuItem({ Text("New conversation") }, { menu = false; onCreate(computer.id, tree.workspace) })
                            }
                        }
                    }
                }
                items(tree.conversations, key = { "conversation:${computer.id}:${tree.workspace.id}:${it.id}" }) { item ->
                    val available = item.available && state.isOnline(computer.id)
                    Column(Modifier.padding(start = 20.dp).fillMaxWidth().clickable { onOpen(Route(computer.id, item.id, item.title)) }
                        .padding(vertical = 9.dp)) {
                        Text(item.title, color = if (available) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurface.copy(alpha = 0.45f))
                        val activity = item.updatedAt.takeIf { it > 0 }?.let { DateUtils.getRelativeTimeSpanString(it).toString() }
                        val marker = if (available && item.waiting) "Waiting" else if (available && item.running) "Running" else null
                        val description = listOfNotNull(marker, activity).joinToString(" · ")
                        if (description.isNotEmpty()) Text(description, style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
            item(key = "separator:${computer.id}") { HorizontalDivider() }
        }
    }
}

@Composable private fun ConversationTabs(state: MobileState, current: Route) {
    if (current.parent != null) {
        ConversationScreen(state, current)
        return
    }
    var selected by remember { mutableStateOf(0) }
    DisposableEffect(selected, current) {
        state.showAgents(current.takeIf { selected == 1 })
        onDispose { state.showAgents(null) }
    }
    Column(Modifier.fillMaxSize()) {
        SecondaryTabRow(selectedTabIndex = selected) {
            Tab(selected == 0, onClick = { selected = 0 }, text = { Text("Conversation") })
            Tab(selected == 1, onClick = { selected = 1 }, text = { Text("Agents") })
        }
        if (selected == 0) ConversationScreen(state, current) else AgentScreen(state.agentSnapshot) { agent ->
            state.open(Route(current.computer, agent.id, agent.title, parent = current.id))
        }
    }
}

@Composable private fun ConversationScreen(state: MobileState, current: Route) {
    val page = state.transcript
    val rows = page?.items.orEmpty()
    val online = state.isOnline(current.computer)
    val scroll = rememberLazyListState()
    var followLatest by remember { mutableStateOf(true) }
    if (!online && state.connection == Connection.CONNECTED) StatusBar(if (current.computer == "mac") "This Mac is offline" else "Ubuntu is offline")
    LaunchedEffect(scroll) {
        scroll.interactionSource.interactions.collectLatest { interaction ->
            when (interaction) {
                is DragInteraction.Start -> followLatest = false
                is DragInteraction.Stop, is DragInteraction.Cancel -> {
                    snapshotFlow { scroll.isScrollInProgress }.first { !it }
                    followLatest = !scroll.canScrollForward
                }
            }
        }
    }
    LaunchedEffect(scroll, followLatest) {
        if (!followLatest) return@LaunchedEffect
        // Follow Markdown as it grows, keeping the start of a tall reply visible.
        snapshotFlow {
            val layout = scroll.layoutInfo
            val index = layout.totalItemsCount - 1
            val last = layout.visibleItemsInfo.lastOrNull()
            val clipped = last?.index != index ||
                last.offset > maxOf(layout.viewportStartOffset, layout.viewportEndOffset - last.size)
            if (scroll.canScrollForward && index >= 0 && clipped) index to last?.size else null
        }.collect { target -> target?.let { (index) -> scroll.scrollToItem(index) } }
    }
    LaunchedEffect(scroll, followLatest) {
        if (!followLatest) snapshotFlow { scroll.isScrollInProgress && scroll.firstVisibleItemIndex < 2 }
            .collect { top -> if (top) state.older() }
    }
    Column(Modifier.fillMaxSize()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = scroll, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (page?.before != null) item(key = "older") {
                TextButton(enabled = !state.loadingOlder && state.isOnline(current.computer), onClick = {
                    followLatest = false
                    state.older()
                }) {
                    Text(if (state.loadingOlder) "Loading…" else "Load earlier messages")
                }
            }
            if (page == null && online) item { Text("Loading conversation…", Modifier.padding(16.dp)) }
            if (page != null && rows.isEmpty()) item { Text("No messages yet", Modifier.padding(16.dp)) }
            items(rows, key = { it.id }) { item -> TranscriptRow(item) }
        }
        if (current.parent == null) {
            val waiting = state.waiting.filter { it.computer == current.computer && it.decision.session == current.id }
            if (waiting.isNotEmpty()) Column(Modifier.fillMaxWidth().heightIn(max = 340.dp).verticalScroll(rememberScrollState())) {
                waiting.forEach { pending -> key(pending.key) { DecisionCard(state, pending) } }
            }
            state.error?.let { StatusBar(it) }
            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp)) {
                OutlinedTextField(state.draft, state::editDraft, label = { Text("Message") }, enabled = online,
                    modifier = Modifier.fillMaxWidth(), minLines = 2, maxLines = 5)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.align(Alignment.End)) {
                    if (page?.running == true) TextButton(enabled = online && !state.actionBusy, onClick = state::stop) { Text("Stop") }
                    Button(enabled = online && !state.actionBusy && state.draft.isNotBlank(), onClick = {
                        followLatest = true
                        state.send()
                    }) { Text("Send") }
                }
            }
        } else StatusBar("Agent conversation · Read only")
    }
}

@Composable private fun TranscriptRow(item: TranscriptItem) {
    val modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
    when (item.kind) {
        // Keep the row in the viewport while Markdown parses asynchronously.
        "assistant" -> SelectionContainer(modifier.heightIn(min = 1.dp)) { ThemedMarkdown(item.text.orEmpty()) }
        "tool" -> {
            var expanded by remember(item.id) { mutableStateOf(false) }
            Card(modifier.clickable { expanded = !expanded }) {
                Column(Modifier.fillMaxWidth().padding(10.dp)) {
                    Text(listOfNotNull(item.summary ?: item.name, item.state).joinToString(" · "), maxLines = 1)
                    if (expanded) Text(item.excerpt ?: "No result yet", Modifier.padding(top = 6.dp))
                }
            }
        }
        "user" -> Surface(modifier, color = MaterialTheme.colorScheme.secondaryContainer, shape = MaterialTheme.shapes.medium) {
            SelectionContainer { Text(item.text.orEmpty(), Modifier.padding(12.dp)) }
        }
        else -> Text(item.text.orEmpty(), modifier, style = MaterialTheme.typography.labelLarge)
    }
}
