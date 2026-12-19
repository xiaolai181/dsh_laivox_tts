import React from 'react'
import { ArrowLeft, AudioLines, Bell, BookOpen, BookPlus, BookText, CheckCircle2, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Command, Square, Play, Pause, Pin, Palette, Settings, Menu, MessageSquare, X, Moon, Volume2, Ellipsis, Search, Server, Upload, Plus, Check, Headphones, Pencil, Library, Bookmark, LoaderCircle, ListTodo, HardDrive, Cpu, Clock3, CircleAlert, Mic, Star, Download, Trash2, Flag, Lock, Unlock, Undo2, Redo2, Scissors, Merge, RefreshCw, Layers, SlidersHorizontal, Repeat, Sparkles, Eye, EyeOff, ExternalLink } from 'lucide-react'

const icons = { ArrowLeft, AudioLines, Bell, BookOpen, BookPlus, BookText, CheckCircle2, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Command, Square, Play, Pause, Pin, Palette, Settings, Menu, MessageSquare, X, Moon, Volume2, Ellipsis, Search, Server, Upload, Plus, Check, Headphones, Pencil, Library, Bookmark, LoaderCircle, ListTodo, HardDrive, Cpu, Clock3, CircleAlert, Mic, Star, Download, Trash2, Flag, Lock, Unlock, Undo2, Redo2, Scissors, Merge, RefreshCw, Layers, SlidersHorizontal, Repeat, Sparkles, Eye, EyeOff, ExternalLink }
export function Icon({ name, size = 16 }) {
  const Component = icons[name]
  return Component ? <Component size={size} strokeWidth={1.8} aria-hidden="true"/> : null
}
