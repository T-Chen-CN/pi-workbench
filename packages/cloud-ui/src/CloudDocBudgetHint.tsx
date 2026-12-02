import React, { useMemo } from 'react'
import { AlertTriangle } from 'lucide-react'
import { translate, type Language } from '@pi-workbench/i18n'
import { Caption, DataText } from '@pi-workbench/ui'
import { evaluateCloudDocBudget, type CloudDocBudgetKey } from 'pi-bridge/protocol'

export interface CloudDocBudgetHintProps {
  docName: CloudDocBudgetKey
  content: string
  language?: Language
}

/**
 * 配置类 Markdown 文档注入预算实时提示条（桌面端与 Web 端共用）。
 * 严格区分「精简软建议」与「单份硬注入上限」，彻底消除静默截断盲区。
 */
export const CloudDocBudgetHint: React.FC<CloudDocBudgetHintProps> = ({
  docName,
  content,
  language = 'zh',
}) => {
  const evalResult = useMemo(() => evaluateCloudDocBudget(docName, content), [docName, content])
  const percent = Math.min(100, Math.round((evalResult.estimatedTokens / evalResult.maxTokens) * 100))

  const barToneClass =
    evalResult.status === 'truncated'
      ? 'bg-danger'
      : evalResult.status === 'advisory'
        ? 'bg-warning'
        : 'bg-accent'

  const statusToneClass =
    evalResult.status === 'truncated'
      ? 'text-danger'
      : evalResult.status === 'advisory'
        ? 'text-warning'
        : 'text-ink-muted'

  const statusMessage =
    evalResult.status === 'truncated'
      ? translate(language, 'cloudDocBudgetTruncated', {
          maxTokens: evalResult.maxTokens.toLocaleString(),
        })
      : evalResult.status === 'advisory'
        ? translate(language, 'cloudDocBudgetAdvisory', {
            recommended: evalResult.recommendedTokens.toLocaleString(),
          })
        : translate(language, 'cloudDocBudgetOk', {
            recommended: evalResult.recommendedTokens.toLocaleString(),
          })

  return (
    <div className="mt-1 flex flex-col gap-1">
      <div
        className="h-1 w-full overflow-hidden rounded-sm bg-sunken"
        role="progressbar"
        aria-valuenow={evalResult.estimatedTokens}
        aria-valuemin={0}
        aria-valuemax={evalResult.maxTokens}
      >
        <div
          className={`h-full transition-all ${barToneClass}`}
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Caption className={`inline-flex items-center gap-1 ${statusToneClass}`}>
          {evalResult.status !== 'ok' && (
            <AlertTriangle size={12} className="flex-shrink-0" aria-hidden="true" />
          )}
          <span>{statusMessage}</span>
        </Caption>
        <DataText
          className={`flex-shrink-0 tabular-nums ${
            evalResult.status === 'truncated' ? 'text-danger' : 'text-ink-muted'
          }`}
        >
          {translate(language, 'cloudDocBudgetCounter', {
            tokens: evalResult.estimatedTokens.toLocaleString(),
            maxTokens: evalResult.maxTokens.toLocaleString(),
            chars: evalResult.chars.toLocaleString(),
          })}
        </DataText>
      </div>
    </div>
  )
}
