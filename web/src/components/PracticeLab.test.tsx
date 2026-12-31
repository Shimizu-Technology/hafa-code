import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POSTHOG_NO_CAPTURE_CLASS, REPLAY_MASK_OUTPUT_CLASS, REPLAY_MASK_TEXT_SELECTOR } from '../lib/analytics'
import { practiceChallengeById } from '../lib/practiceLab'
import { PracticeLab } from './PracticeLab'
import { PracticeSessionPanel } from './PracticeSessionPanel'

afterEach(cleanup)

describe('PracticeLab', () => {
  it('opens on the current language and can start a challenge from another language', async () => {
    const user = userEvent.setup()
    const onStartChallenge = vi.fn()
    render(
      <PracticeLab
        completedChallengeIds={['java-variables-greeting']}
        initialKind="java"
        open
        onClose={vi.fn()}
        onStartChallenge={onStartChallenge}
      />,
    )

    expect(screen.getByRole('button', { name: /Java 1\/15/i }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByText('1 of 15 complete')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Python' }))
    expect(screen.getByText('0 of 15 complete')).toBeTruthy()
    await user.click(within(screen.getByLabelText('Challenge filters')).getByRole('button', { name: 'Builder' }))
    const loopChallenge = screen.getByRole('heading', { name: 'Count the stops' }).closest('article')!
    await user.click(within(loopChallenge).getByRole('button', { name: 'Start challenge' }))

    expect(onStartChallenge).toHaveBeenCalledWith(practiceChallengeById('python-loop-stops'))
  })

  it('searches concepts within the selected language', async () => {
    const user = userEvent.setup()
    render(<PracticeLab completedChallengeIds={[]} initialKind="web" open onClose={vi.fn()} onStartChallenge={vi.fn()} />)

    await user.type(screen.getByRole('searchbox'), 'responsive')
    expect(screen.getByRole('heading', { name: 'Make a responsive grid' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Build a profile card' })).toBeNull()
  })

  it('filters by difficulty and completion status while showing level progress', async () => {
    const user = userEvent.setup()
    render(<PracticeLab completedChallengeIds={['java-variables-greeting']} initialKind="java" open onClose={vi.fn()} onStartChallenge={vi.fn()} />)

    expect(screen.getByRole('progressbar', { name: '1 of 5 Starter challenges complete' })).toBeTruthy()
    const filters = screen.getByLabelText('Challenge filters')
    await user.click(within(filters).getByRole('button', { name: 'Builder' }))
    expect(screen.getByRole('heading', { name: 'Count the stops' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Build a greeting' })).toBeNull()

    const difficultyFilters = screen.getByText('Difficulty').closest('fieldset')!
    await user.click(within(difficultyFilters).getByRole('button', { name: 'All' }))
    await user.click(within(filters).getByRole('button', { name: 'Completed' }))
    expect(screen.getByRole('heading', { name: 'Build a greeting' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Count the stops' })).toBeNull()
  })

  it('returns to a highlighted challenge in its language', () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })

    try {
      const { container } = render(
        <PracticeLab
          completedChallengeIds={['java-variables-greeting']}
          focusChallengeId="java-loop-stops"
          initialKind="ruby"
          open
          onClose={vi.fn()}
          onStartChallenge={vi.fn()}
        />,
      )

      expect(screen.getByRole('button', { name: /Java 1\/15/i }).getAttribute('aria-current')).toBe('page')
      expect(container.querySelector('[data-practice-challenge-id="java-loop-stops"]')?.classList.contains('current')).toBe(true)
      expect(screen.getByText('Your place')).toBeTruthy()
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: originalScrollIntoView })
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      }
    }
  })

  it('follows a changed initial language without requiring a remount', () => {
    const props = { completedChallengeIds: [], open: true, onClose: vi.fn(), onStartChallenge: vi.fn() }
    const { rerender } = render(<PracticeLab {...props} initialKind="ruby" />)

    rerender(<PracticeLab {...props} initialKind="java" />)

    expect(screen.getByRole('button', { name: 'Java' }).getAttribute('aria-current')).toBe('page')
  })

  it('shows and clears an empty search, then closes with Escape', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<PracticeLab completedChallengeIds={[]} initialKind="ruby" open onClose={onClose} onStartChallenge={vi.fn()} />)

    await user.type(screen.getByRole('searchbox'), 'not-a-real-concept')
    expect(screen.getByRole('heading', { name: /no challenges match/i })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getAllByRole('button', { name: 'Start challenge' })).toHaveLength(15)
    await user.keyboard('{Escape}')

    expect(onClose).toHaveBeenCalledOnce()
  })

  it('closes from both the close button and backdrop', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const { container } = render(<PracticeLab completedChallengeIds={[]} initialKind="web" open onClose={onClose} onStartChallenge={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Close practice lab' }))
    expect(onClose).toHaveBeenCalledOnce()
    fireEvent.click(container.querySelector('.guide-backdrop')!)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('PracticeSessionPanel', () => {
  it('reveals hints progressively and exposes actionable check results', async () => {
    const user = userEvent.setup()
    const onCheck = vi.fn()
    const challenge = practiceChallengeById('ruby-loop-stops')!
    render(
      <PracticeSessionPanel
        challenge={challenge}
        checking={false}
        completed={false}
        result={{
          passed: false,
          checks: [
            { label: 'Use a loop', passed: true },
            { label: 'Output matches “Stop 1 / Stop 2 / Stop 3”', passed: false },
          ],
          expectedOutput: 'Stop 1\nStop 2\nStop 3',
          actualOutput: 'Stop 1',
        }}
        onCheck={onCheck}
        onOpenLab={vi.fn()}
        nextChallenge={null}
        onStartNext={vi.fn()}
      />,
    )

    expect(screen.queryByText(/inclusive Ruby range/i)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show a hint' }))
    expect(screen.getByText(/inclusive Ruby range/i)).toBeTruthy()
    expect(screen.getByText(/Almost there/i)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Check my work' }))
    expect(onCheck).toHaveBeenCalledOnce()
  })

  it('offers the next challenge and a route back to the lab after completion', async () => {
    const user = userEvent.setup()
    const onOpenLab = vi.fn()
    const onStartNext = vi.fn()
    render(
      <PracticeSessionPanel
        challenge={practiceChallengeById('java-variables-greeting')!}
        checking={false}
        completed
        nextChallenge={practiceChallengeById('java-arithmetic-total')!}
        result={{ passed: true, checks: [{ label: 'Set the name variable to Lina', passed: true }] }}
        onCheck={vi.fn()}
        onOpenLab={onOpenLab}
        onStartNext={onStartNext}
      />,
    )

    expect(screen.getByText('Up next · Starter')).toBeTruthy()
    expect(screen.getByText('Calculate an order total')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Next challenge' }))
    await user.click(screen.getByRole('button', { name: 'Back to Practice Lab' }))
    expect(onStartNext).toHaveBeenCalledOnce()
    expect(onOpenLab).toHaveBeenCalledOnce()
  })

  it('marks practice output comparisons for replay masking and autocapture exclusion', () => {
    const { container } = render(
      <PracticeSessionPanel
        challenge={practiceChallengeById('java-variables-greeting')!}
        checking={false}
        completed={false}
        nextChallenge={null}
        result={{
          passed: false,
          checks: [{ label: 'Prints greeting', passed: false }],
          expectedOutput: 'Hello, Lina',
          actualOutput: 'Hello, StudentSecret',
        }}
        onCheck={vi.fn()}
        onOpenLab={vi.fn()}
        onStartNext={vi.fn()}
      />,
    )

    const comparison = container.querySelector('.practice-output-comparison')
    expect(comparison).toBeTruthy()
    expect(comparison?.classList.contains(REPLAY_MASK_OUTPUT_CLASS)).toBe(true)
    expect(comparison?.classList.contains(POSTHOG_NO_CAPTURE_CLASS)).toBe(true)
    expect(comparison?.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)
  })
})
