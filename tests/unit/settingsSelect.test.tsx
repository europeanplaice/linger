import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { SettingsSelect } from '../../src/components/SettingsSelect'

describe('SettingsSelect keyboard navigation', () => {
  const options = [
    { value: 'off', label: 'Off' },
    { value: 'au', label: 'Australia' },
    { value: 'br', label: 'Brazil' },
    { value: 'jp', label: 'Japan' },
    { value: 'us', label: 'United States' },
  ]

  beforeEach(() => {
    // jsdom doesn't implement the Popover API and hides [popover] elements by default.
    HTMLElement.prototype.showPopover = function () { this.removeAttribute('popover') }
    HTMLElement.prototype.hidePopover = function () { this.setAttribute('popover', 'manual') }
  })

  it('supports Home, End, and wrap-around type-ahead selection', () => {
    const onChange = vi.fn()
    render(<SettingsSelect aria-label="Holidays" value="br" onChange={onChange} options={options} />)

    const trigger = screen.getByRole('button', { name: 'Holidays' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })

    const items = screen.getAllByRole('option', { hidden: true })
    expect(document.activeElement).toBe(items[2])

    fireEvent.keyDown(items[2], { key: 'End' })
    expect(document.activeElement).toBe(items[4])

    // Wrap-around type-ahead from the last option should land on Australia.
    fireEvent.keyDown(items[4], { key: 'a' })
    expect(document.activeElement).toBe(items[1])

    fireEvent.keyDown(items[1], { key: 'Home' })
    expect(document.activeElement).toBe(items[0])

    fireEvent.keyDown(items[0], { key: 'j' })
    expect(document.activeElement).toBe(items[3])

    fireEvent.keyDown(items[3], { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('jp')
  })
})
