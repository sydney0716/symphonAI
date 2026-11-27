import { Fragment, useMemo, type ReactNode } from 'react'
import { Linking, Platform, ScrollView, Text, View } from 'react-native'
import { marked, type Token, type Tokens } from 'marked'
import { themeTokens } from './theme.generated'
import { Body, useTheme } from './ui'

const mono = Platform.OS === 'web' ? themeTokens.webFonts.code : 'monospace'
const safeLink = (href: string) => /^(https?:|mailto:)/i.test(href)

function Inline({ tokens }: { tokens: Token[] }) {
  const theme = useTheme()
  return tokens.map((token, index) => {
    switch (token.type) {
      case 'strong': return <Text key={index} style={{ fontWeight: 'bold' }}><Inline tokens={(token as Tokens.Strong).tokens} /></Text>
      case 'em': return <Text key={index} style={{ fontStyle: 'italic' }}><Inline tokens={(token as Tokens.Em).tokens} /></Text>
      case 'del': return <Text key={index} style={{ textDecorationLine: 'line-through' }}><Inline tokens={(token as Tokens.Del).tokens} /></Text>
      case 'codespan': return <Text key={index} style={{ fontFamily: mono, backgroundColor: theme.sidebar }}>{(token as Tokens.Codespan).text}</Text>
      case 'link': {
        const link = token as Tokens.Link
        return safeLink(link.href) ? <Text key={index} accessibilityRole="link" style={{ color: theme.link, textDecorationLine: 'underline' }}
          onPress={() => { void Linking.openURL(link.href).catch(() => {}) }}><Inline tokens={link.tokens} /></Text>
          : <Fragment key={index}><Inline tokens={link.tokens} /></Fragment>
      }
      case 'br': return <Fragment key={index}>{'\n'}</Fragment>
      default: {
        const leaf = token as Tokens.Text
        return <Fragment key={index}>{leaf.tokens ? <Inline tokens={leaf.tokens} /> : leaf.text ?? token.raw}</Fragment>
      }
    }
  })
}

function Block({ token }: { token: Token }): ReactNode {
  const theme = useTheme()
  switch (token.type) {
    case 'space': return null
    case 'heading': {
      const entry = token as Tokens.Heading
      const size = entry.depth < 3 ? theme.type.body.fontSize + (entry.depth === 1 ? 8 : 4) : theme.type.body.fontSize
      return <Body weight="bold" style={{ fontSize: size, lineHeight: size + 8 }}><Inline tokens={entry.tokens} /></Body>
    }
    case 'paragraph': return <Body><Inline tokens={(token as Tokens.Paragraph).tokens} /></Body>
    case 'text': {
      const entry = token as Tokens.Text
      return <Body>{entry.tokens ? <Inline tokens={entry.tokens} /> : entry.text}</Body>
    }
    case 'code': return <ScrollView horizontal style={{ backgroundColor: theme.sidebar, borderRadius: theme.spacing.sm }}>
      <Body small style={{ fontFamily: mono, padding: theme.spacing.md }}>{(token as Tokens.Code).text}</Body>
    </ScrollView>
    case 'list': {
      const list = token as Tokens.List
      return list.items.map((item, index) => <View key={index} style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
        <Body>{item.task ? item.checked ? '☑' : '☐' : list.ordered ? `${Number(list.start) + index}.` : '•'}</Body>
        <View style={{ flex: 1 }}>{item.tokens.map((part, partIndex) => <Block key={partIndex} token={part} />)}</View>
      </View>)
    }
    case 'blockquote': return <View style={{ borderLeftWidth: 2, borderColor: theme.border, paddingLeft: theme.spacing.md }}>
      {(token as Tokens.Blockquote).tokens.map((part, index) => <Block key={index} token={part} />)}
    </View>
    case 'table': {
      const table = token as Tokens.Table
      return <ScrollView horizontal><View style={{ borderWidth: 1, borderRadius: theme.spacing.xs, borderColor: theme.border }}>
        {[table.header, ...table.rows].map((row, index) => <View key={index} style={{ flexDirection: 'row',
          borderTopWidth: index ? 1 : 0, borderColor: theme.border, backgroundColor: index ? undefined : theme.sidebar }}>
          {row.map((cell, column) => <Body key={column} weight={index ? undefined : 'bold'}
            style={{ width: 144, padding: theme.spacing.sm, textAlign: cell.align ?? 'left' }}><Inline tokens={cell.tokens} /></Body>)}
        </View>)}
      </View></ScrollView>
    }
    case 'hr': return <View style={{ height: 1, backgroundColor: theme.border }} />
    default: return <Body>{(token as Tokens.Text).text ?? token.raw}</Body>
  }
}

export default function Markdown({ text }: { text: string }) {
  const theme = useTheme()
  const blocks = useMemo(() => marked.lexer(text, { gfm: true }), [text])
  return <View style={{ gap: theme.spacing.sm }}>{blocks.map((token, index) => <Block key={index} token={token} />)}</View>
}
