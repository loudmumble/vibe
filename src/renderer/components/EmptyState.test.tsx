// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { EmptyState } from './EmptyState';

describe('EmptyState', () => {
  it('renders title', () => {
    render(<EmptyState title="No items found" />);
    expect(screen.getByText('No items found')).toBeInTheDocument();
  });

  it('renders description when provided', () => {
    render(
      <EmptyState
        title="No items"
        description="Create your first item to get started"
      />
    );
    expect(screen.getByText('Create your first item to get started')).toBeInTheDocument();
  });

  it('renders action button when provided', () => {
    const onAction = vi.fn();
    render(
      <EmptyState
        title="No items"
        actionLabel="Create Item"
        onAction={onAction}
      />
    );
    expect(screen.getByText('Create Item')).toBeInTheDocument();
  });

  it('calls onAction when button clicked', () => {
    const onAction = vi.fn();
    render(
      <EmptyState
        title="No items"
        actionLabel="Create Item"
        onAction={onAction}
      />
    );
    fireEvent.click(screen.getByText('Create Item'));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('renders custom icon', () => {
    render(<EmptyState title="Empty" icon="📭" />);
    expect(screen.getByText('📭')).toBeInTheDocument();
  });

  it('does not render action button when onAction not provided', () => {
    render(<EmptyState title="No items" actionLabel="Create" />);
    expect(screen.queryByText('Create')).not.toBeInTheDocument();
  });
});
