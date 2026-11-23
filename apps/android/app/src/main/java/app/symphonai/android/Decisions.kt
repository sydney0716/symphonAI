package app.symphonai.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.mikepenz.markdown.m3.Markdown
import kotlinx.serialization.Serializable

@Serializable internal data class DecisionOption(val label: String, val description: String? = null)
@Serializable internal data class Decision(val id: String, val session: String, val conversation: String, val time: Long, val kind: String,
    val title: String, val detail: String? = null, val specs: List<String> = emptyList(), val options: List<DecisionOption> = emptyList(),
    val custom: Boolean = false, val multi: Boolean = false, val tool: String? = null, val reason: String? = null, val summary: String? = null)
@Serializable internal data class Decisions(val decisions: List<Decision>)
@Serializable internal data class Answer(val selected: List<String>, val custom: String? = null)
@Serializable internal data class AnswerBody(val answer: Answer)
@Serializable internal data class AgentWork(val id: String, val title: String, val state: String)
@Serializable internal data class AgentLoop(val id: String, val title: String, val state: String, val specs: List<AgentWork> = emptyList())
@Serializable internal data class WorkAgent(val id: String, val title: String, val role: String? = null, val model: String? = null,
    val state: String, val spec: String? = null)
@Serializable internal data class Agents(val agents: List<WorkAgent>, val loops: List<AgentLoop> = emptyList())
internal data class Pending(val computer: String, val decision: Decision) {
    val key get() = "$computer:${decision.id}"
}
internal data class AnswerState(val sending: Boolean = false, val error: String? = null, val accepted: Boolean = false)

@Composable internal fun DecisionCard(state: MobileState, pending: Pending) {
    val decision = pending.decision
    val answerState = state.answers[pending.key]
    val enabled = state.isOnline(pending.computer) && answerState?.sending != true && answerState?.accepted != true
    var selected by remember(pending.key) { mutableStateOf(setOf<String>()) }
    var custom by remember(pending.key) { mutableStateOf("") }
    var revising by remember(pending.key) { mutableStateOf(false) }
    var confirm by remember(pending.key) { mutableStateOf<Answer?>(null) }
    val canReject = setOf("deny", "reject", "discard")
    fun submit(options: List<String>, note: String? = null) {
        val answer = Answer(options, note?.trim()?.takeIf { it.isNotEmpty() })
        if (options.any { it.lowercase() in canReject }) confirm = answer else state.answer(pending, answer)
    }
    Card(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
        Column(Modifier.fillMaxWidth().heightIn(max = 330.dp).verticalScroll(rememberScrollState()).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(decision.title, style = MaterialTheme.typography.titleMedium)
            when (decision.kind) {
                "tool" -> {
                    decision.tool?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
                    decision.reason?.let { Text(it) }
                    decision.summary?.let { Text(it) }
                    val once = decision.options.firstOrNull { it.label.equals("Allow once", true) }?.label ?: "Allow once"
                    val deny = decision.options.firstOrNull { it.label.equals("Deny", true) }?.label ?: "Deny"
                    Row {
                        Button(enabled = enabled, onClick = { submit(listOf(once)) }) { Text("Allow once") }
                        TextButton(enabled = enabled, onClick = { submit(listOf(deny)) }) { Text("Deny") }
                    }
                }
                "plan" -> {
                    decision.detail?.takeIf { it.isNotBlank() }?.let { Markdown(it) }
                    decision.specs.forEachIndexed { index, spec -> Text("${index + 1}. $spec") }
                    decision.options.forEach { option ->
                        val revise = decision.custom && (option.label.equals("Keep planning", true) || option.label.equals("Revise", true))
                        if (revise && revising) {
                            OutlinedTextField(custom, { custom = it }, label = { Text("What should change?") }, enabled = enabled, modifier = Modifier.fillMaxWidth())
                            Button(enabled = enabled && custom.isNotBlank(), onClick = { submit(listOf(option.label), custom) }) { Text("Send revision") }
                        } else TextButton(enabled = enabled, onClick = { if (revise) revising = true else submit(listOf(option.label)) }) { Text(option.label) }
                    }
                }
                else -> {
                    decision.detail?.takeIf { it.isNotBlank() }?.let { Markdown(it) }
                    decision.options.forEach { option ->
                        if (decision.multi) Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(option.label in selected, enabled = enabled, onCheckedChange = { checked -> selected = if (checked) selected + option.label else selected - option.label })
                            Column { Text(option.label); option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) } }
                        } else {
                            TextButton(enabled = enabled, onClick = { submit(listOf(option.label), custom) }) { Text(option.label) }
                            option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                    if (decision.custom) OutlinedTextField(custom, { custom = it }, label = { Text("Custom answer") }, enabled = enabled, modifier = Modifier.fillMaxWidth())
                    if (decision.multi || decision.custom) Button(enabled = enabled && (selected.isNotEmpty() || custom.isNotBlank()),
                        onClick = { submit(decision.options.map { it.label }.filter { it in selected }, custom) }) { Text("Send answer") }
                }
            }
            if (answerState?.sending == true) Text("Sending answer…", style = MaterialTheme.typography.labelMedium)
            if (answerState?.accepted == true) Text("Answer sent", style = MaterialTheme.typography.labelMedium)
            answerState?.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
    confirm?.let { answer ->
        val option = answer.selected.first { it.lowercase() in canReject }
        AlertDialog(onDismissRequest = { confirm = null }, title = { Text("Confirm $option") },
            text = { Text("Send this answer to ${decision.conversation}?") },
            confirmButton = { TextButton(onClick = { confirm = null; state.answer(pending, answer) }) { Text(option) } },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text("Cancel") } })
    }
}

@Composable internal fun AgentScreen(snapshot: Agents?, onAgent: (WorkAgent) -> Unit) {
    LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (snapshot == null) item { Text("Loading agents…", Modifier.padding(16.dp)) }
        else if (snapshot.agents.isEmpty() && snapshot.loops.isEmpty()) item { Text("No agents or loops yet", Modifier.padding(16.dp)) }
        if (snapshot != null) {
            items(snapshot.agents, key = { "agent:${it.id}" }) { agent ->
                Card(Modifier.fillMaxWidth().padding(horizontal = 12.dp).clickable { onAgent(agent) }) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(agent.title, style = MaterialTheme.typography.titleMedium)
                        Text(listOfNotNull(agent.role, agent.model, agent.state).joinToString(" · "), style = MaterialTheme.typography.bodySmall)
                        agent.spec?.let { Text(it) }
                    }
                }
            }
            items(snapshot.loops, key = { "loop:${it.id}" }) { loop ->
                Card(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("${loop.title} · ${loop.state.replace('_', ' ')}", style = MaterialTheme.typography.titleMedium)
                        loop.specs.forEach { spec -> Text("${spec.title} · ${spec.state.replace('_', ' ')}") }
                    }
                }
            }
        }
    }
}
